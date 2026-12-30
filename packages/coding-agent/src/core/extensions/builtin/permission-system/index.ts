import { hasOpenerRefusal, refusesApprovals } from "../../../opener-approvals.ts";
import { SettingsManager } from "../../../settings-manager.ts";
import { sessionSettingsManagerOf } from "../../../session-settings-registry.ts";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolCallEventResult } from "../../types.ts";
import { combinedToolCallSignal } from "../../tool-call-signal.ts";
import { extractPatchedPaths } from "../gpt-apply-patch/index.ts";
import { decideAuto } from "./auto-policy.ts";
import { createCellDecision, registerCellAuthorizer, updateCellEnforcement } from "./cell-decision.ts";
import { PERMISSION_PRESET_NAMES, parsePermissionFlag, parsePermissionPresetFlag } from "./cli.ts";
import { aliasAllowIgnoredNotice, disabled, pathPatternIgnoredNotice, unknownRuleNameNotice } from "./config.ts";
import { findDenyProvenance } from "./deny-provenance.ts";
import { forgetDispatchApproval, registerDispatchAuthorizer } from "./dispatch.ts";
import { prepareMcpDispatchApproval } from "./dispatch-metadata.ts";
import { createDispatchAuthorizer } from "./dispatch-policy.ts";
import { createEventEmitter } from "./events.ts";
import { INTERNAL_PERMISSION_TOOLS } from "./internal-tools.ts";
import { handleNoUI } from "./non-interactive.ts";
import { noticeText } from "./notice-text.ts";
import {
	createBuiltinParserRegistry,
	type ParserRegistry,
	permissionRequestsFor,
	toolOwnedPermissionRequests,
} from "./parsers.ts";
import { decideWithPathFacts, PathFacts } from "./path-facts.ts";
import { sharedPathIdentityResolver } from "./path-identity-host.ts";
import { readDecisionPresetOverride, registerPermissionPresetReader } from "./preset-registry.ts";
import { showPermissionPrompt } from "./prompt.ts";
import { PermissionService } from "./service.ts";
import { loadPermissionSettings } from "./settings.ts";
import { assertPermissionSettingsLoaded } from "./settings-load-guard.ts";
import { appendApproved, approvedFileVersion } from "./storage.ts";
import { createWalkEntryPolicy } from "./walk-entry-policy.ts";
import {
	CorrectedError,
	DeniedError,
	type PermissionPresetName,
	RejectedError,
	type Request,
	type Ruleset,
} from "./types.ts";

function createRequestIDFactory(): () => string {
	let counter = 0;
	return () => {
		counter += 1;
		return `permission-${counter}`;
	};
}

function getReason(error: unknown): string {
	if (error instanceof DeniedError || error instanceof CorrectedError || error instanceof RejectedError) {
		return error.message;
	}

	if (error instanceof Error) {
		return error.message;
	}

	return "Permission request was rejected.";
}

/**
 * A DeniedError's refusal as the model receives it: the error's own message (which tells it not to reach the
 * result another way), followed by the deciding settings rule and its layer when one can be found. With no
 * settings manager or no matching rule, the message is returned alone; an unblock hint is added only when no
 * other layer still denies the call.
 */
function denyReason(
	error: DeniedError,
	settingsManager: SettingsManager | null,
	cliRuleset: Ruleset,
	request: Request,
	service?: PermissionService,
): string {
	if (settingsManager === null) return error.message;
	const matchesIdentity = service?.identityMatcher(request.pathClass ?? request.permission, error.identity);
	const provenance = findDenyProvenance(
		settingsManager,
		cliRuleset,
		request.permission,
		request.patterns,
		matchesIdentity,
	);
	if (!provenance) return error.message;
	const source = provenance.layer === "cli" ? "--permission" : `${provenance.layer} settings.json`;
	// Only promise an unblock when no other layer still denies the call: naming the winning rule and
	// telling the user to edit it is wrong when a second deny would keep blocking.
	const unblock = provenance.otherLayerDenies ? "" : " The user can edit that entry to allow this call.";
	return `${error.message} Denied by ${provenance.layer} permission rule ${noticeText(provenance.permission)}:${noticeText(provenance.pattern)} = deny (${source}).${unblock}`;
}

/**
 * An "Always" answer takes effect for other open sessions at once: it is appended to the approved
 * store now, not at session shutdown (senpi#2465). The service then drops its own copies, so the shutdown append
 * finds only answers the store did not take, and the JSONL contract keeps one line per rule.
 */
function persistAlways(agentDir: string, cwd: string, request: Request, service: PermissionService): void {
	const rules = request.always.map((pattern) => ({
		permission: request.permission,
		pattern,
		action: "allow" as const,
	}));
	// A store that doesn't count yet gets the answer at session shutdown; until then the service keeps it.
	if (rules.length === 0 || service.storeRests()) return;
	// MEDIUM 4: a failed write (EACCES, ENOSPC, or another process is changing the store) must not abort the tool call
	// after the ask resolved; the service keeps the rule, so the shutdown append retries it.
	try {
		service.answersStored(appendApproved(agentDir, cwd, rules));
	} catch (error) {
		console.error(
			`permission: failed to persist an Always answer; it will be retried at shutdown (${getReason(error)})`,
		);
	}
}

function createRequestMetadata(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
	const metadata: Record<string, unknown> = {
		toolName,
		...input,
	};

	const pathValue = typeof input.path === "string" ? input.path : undefined;
	const filePathValue = typeof input.file_path === "string" ? input.file_path : undefined;
	const patchTextValue =
		typeof input.input === "string" ? input.input : typeof input.patchText === "string" ? input.patchText : undefined;

	if (toolName === "edit" || toolName === "write" || toolName === "apply_patch" || toolName === "multiedit") {
		metadata.filepath = pathValue ?? filePathValue ?? extractPatchedPaths(patchTextValue ?? "")[0];
	}

	if (toolName === "read") {
		metadata.filePath = pathValue ?? filePathValue;
	}

	return metadata;
}

export default function permissionSystemExtension(pi: ExtensionAPI): void {
	let service: PermissionService | null = null;
	let parserRegistry: ParserRegistry | null = null;
	let cliRuleset: Ruleset = [];
	let staticRuleset: Ruleset = [];
	let activePreset: PermissionPresetName | null = null;
	let setupError: string | null = null;
	// The ignored untrusted project preset of the last load (senpi#8324), shown when a context attaches.
	let presetNotice: string | undefined;
	// The ignored-settings notice, kept apart so it carries the client code.
	let settingNotice: string | undefined;
	// The attached session's own trust decision (senpi#8324): the rules' settings manager reads the project file whatever
	// was decided, so a declined project can still narrow, but only this decides whether it may widen.
	let sessionProjectTrusted: () => boolean = () => false;
	/** The session's trust the loaded rules were read under; a trust taken back anywhere in this process ends it. */
	let loadedProjectTrust = false;
	// The attached session's own settings manager, when it has one; sharing it keeps one owner for trust and notices.
	let sessionSettingsManager: (() => SettingsManager | undefined) | undefined;
	// One notice per start, not once per setting or manager.
	const shownSettingNotices = new Set<string>();
	let activeSettingsManager: SettingsManager | null = null;
	// The `permission-preset` flag value the rules were last loaded from; absent until session_start.
	let loadedPresetFlag: { readonly value: boolean | string | undefined } | undefined;
	let loadedPermissionFlag: boolean | string | undefined;
	const retireAuthorizers = new WeakMap<object, () => void>();
	const retirePresetReaders = new WeakMap<object, () => void>();
	const retireCellAuthorizers = new WeakMap<object, () => void>();
	let cellSession: object | undefined;

	const labelled = refusesApprovals(pi.sessionContext);
	const nextRequestID = createRequestIDFactory();

	let walkCwd: string | undefined;
	pi.registerFilesystemPolicy(createWalkEntryPolicy({ service: () => service, cwd: () => walkCwd }));

	pi.registerFlag("permission", {
		description: "Set permission rules (format: tool=action or tool:pattern=action)",
		type: "string",
	});
	pi.registerFlag("permission-preset", {
		description: `Set permission preset (${PERMISSION_PRESET_NAMES.join(", ")})`,
		type: "string",
	});

	// Boot point (senpi#5218): a session attaches at session_start; a runtime with no session attaches at
	// the first tool call a context sees. Each context attaches once.
	const attachedContexts = new WeakSet<object>();
	// A context with no session manager is the runtime itself: one attach per runtime, keyed here.
	const runtimeKey = {};
	const contextKey = (ctx: ExtensionContext): object => ctx.sessionManager ?? runtimeKey;

	pi.on("session_start", async (_event, ctx) => {
		walkCwd = ctx.cwd;
		attachedContexts.add(contextKey(ctx));
		attach(ctx);
		applyToolDenials();
	});

	// The active set is the session's tool projection, so a context with no session start skips that
	// trim; its denied calls are still refused at tool_call.
	const attachWithoutSession = (ctx: ExtensionContext): void => {
		if (attachedContexts.has(contextKey(ctx))) return;
		walkCwd ??= ctx.cwd;
		attachedContexts.add(contextKey(ctx));
		try {
			attach(ctx);
		} catch {
			// attach recorded the failure in setupError, which refuses this call and every later one.
		}
	};

	const attach = (ctx: ExtensionContext): void => {
		cellSession = contextKey(ctx);
		sessionProjectTrusted = () => ctx.isProjectTrusted();
		sessionSettingsManager = () => sessionSettingsManagerOf(ctx.sessionManager);
		retireCellAuthorizers.get(contextKey(ctx))?.();
		retireCellAuthorizers.set(
			contextKey(ctx),
			registerCellAuthorizer(
				contextKey(ctx),
				createCellDecision(
					() => {
						followPresetAndTrust(ctx.cwd, ctx.agentDir);
						return { service, parsers: parserRegistry, preset: activePreset, setupError };
					},
					(permission, patterns, matchesIdentity) => {
						const rule = activeSettingsManager
							? findDenyProvenance(activeSettingsManager, cliRuleset, permission, patterns, matchesIdentity)
							: undefined;
						return rule ? { permission: rule.permission, pattern: rule.pattern, layer: rule.layer } : undefined;
					},
				),
				() => followPresetAndTrust(ctx.cwd, ctx.agentDir),
			),
		);
		// Registered before loading, so a failed load reports no preset instead of an older load's.
		retirePresetReaders.get(contextKey(ctx))?.();
		retirePresetReaders.set(
			contextKey(ctx),
			registerPermissionPresetReader(contextKey(ctx), () => {
				followPresetAndTrust(ctx.cwd, ctx.agentDir);
				return setupError === null ? (activePreset ?? undefined) : undefined;
			}),
		);
		setupError = null;
		try {
			loadPermissionRules(ctx.cwd, ctx.agentDir);
		} catch (error) {
			// The runner reports a throwing handler and keeps the session running, so a rules
			// failure must block tool calls itself instead of leaving them unchecked (#2617).
			setupError = getReason(error);
			if (cellSession) updateCellEnforcement(cellSession, staticRuleset, activePreset, true);
			throw error;
		}
		if (settingNotice !== undefined) {
			if (ctx.hasUI) ctx.ui.notify(settingNotice, "warning", "project_settings_ignored");
			else process.stderr.write(`Warning: ${settingNotice}\n`);
		}
		if (presetNotice !== undefined) {
			if (ctx.hasUI) ctx.ui.notify(presetNotice, "warning");
			else process.stderr.write(`${presetNotice}\n`);
		}
		retireAuthorizers.get(contextKey(ctx))?.();
		retireAuthorizers.set(contextKey(ctx), registerDispatchAuthorizer(contextKey(ctx), dispatchAuthorizer, ctx));
	};

	// `answered` is the service whose "Always" answers, those the store does not hold, carry over a reload.
	const loadPermissionRules = (cwd: string, agentDir?: string, answered?: PermissionService): void => {
		// Rules are always read fresh from the files, so a rule written during the session counts on the next load.
		// The session's own agentDir scopes global settings; an ambient default would miss the
		// settings a host session actually runs with (senpi#2465).
		const settingsManager =
			agentDir === undefined ? SettingsManager.create(cwd) : SettingsManager.create(cwd, agentDir);
		activeSettingsManager = settingsManager;
		const permissionFlag = pi.getFlag("permission");
		loadedPermissionFlag = permissionFlag;
		const permissionPresetFlag = decisionPresetFlag();
		loadedPresetFlag = { value: permissionPresetFlag };
		const knownPermissionNames = new Set<string>();
		try {
			for (const tool of pi.getAllTools()) knownPermissionNames.add(tool.name);
		} catch {
			// A runtime whose tools cannot be read yet still knows the builtin names in config.ts.
		}
		const cliNotices: string[] = [];
		cliRuleset =
			typeof permissionFlag === "string"
				? parsePermissionFlag(permissionFlag, {
						knownPermissionNames,
						onAliasAllowIgnored: (entry) => cliNotices.push(aliasAllowIgnoredNotice(entry)),
						onPathPatternIgnored: (toolName) => cliNotices.push(pathPatternIgnoredNotice(toolName)),
						onUnknownName: (entry) => cliNotices.push(unknownRuleNameNotice(entry, knownPermissionNames)),
					})
				: [];
		const cliPreset =
			typeof permissionPresetFlag === "string" ? parsePermissionPresetFlag(permissionPresetFlag) : undefined;

		if (typeof permissionPresetFlag === "string" && !cliPreset) {
			throw new Error(
				`Invalid --permission-preset "${permissionPresetFlag}". Expected one of: ${PERMISSION_PRESET_NAMES.join(", ")}.`,
			);
		}

		const rulesNotices = assertPermissionSettingsLoaded(settingsManager);
		const sharedSession = sessionSettingsManager?.();
		const sharedRead =
			sharedSession !== undefined &&
			sharedSession.hasLoadedProjectSettings() &&
			sharedSession.isForFolder(cwd, agentDir);
		const availableSettingNotices = sharedRead
			? sharedSession.drainNotices().map((entry) => entry.error.message)
			: [...rulesNotices, ...(sharedSession?.drainNotices() ?? []).map((entry) => entry.error.message)];
		const settingNotices = availableSettingNotices.filter((notice) => {
			if (shownSettingNotices.has(notice)) return false;
			shownSettingNotices.add(notice);
			return true;
		});
		// A project may loosen the person's rules, or bring answers, only once the person trusted it: a mode doesn't decide that.
		loadedProjectTrust = sessionProjectTrusted();
		const trustedByPerson = loadedProjectTrust && settingsManager.isProjectTrustedByPerson();
		const loadedAt =
			agentDir === undefined ? undefined : { version: approvedFileVersion(agentDir, cwd), trustedByPerson };
		const loadedSettings = loadPermissionSettings(
			settingsManager,
			cliRuleset,
			cwd,
			cliPreset,
			agentDir,
			trustedByPerson,
			{ knownPermissionNames, extraNotices: cliNotices },
		);
		staticRuleset = loadedSettings.staticRuleset;
		activePreset = loadedSettings.preset;
		settingNotice = settingNotices.length > 0 ? settingNotices.join("\n") : undefined;
		presetNotice = loadedSettings.notice;
		const approved = loadedSettings.approved;
		parserRegistry = createBuiltinParserRegistry();
		const previous = service;
		service = new PermissionService(
			staticRuleset,
			approved,
			createEventEmitter(pi),
			{ name: loadedSettings.preset, layer: loadedSettings.presetLayer },
			cwd,
			agentDir,
			sharedPathIdentityResolver(),
			loadedAt,
		);
		if (answered) service.carryAnswers(answered);
		previous?.dispose();
		if (cellSession) updateCellEnforcement(cellSession, staticRuleset, activePreset);
	};

	// The core's delegated-default override wins over a valid or absent preset flag; an invalid one keeps refusing.
	const decisionPresetFlag = (): boolean | string | undefined => {
		const configured = pi.getFlag("permission-preset");
		if (typeof configured === "string" && !parsePermissionPresetFlag(configured)) return configured;
		return (cellSession === undefined ? undefined : readDecisionPresetOverride(cellSession)) ?? configured;
	};

	const applyToolDenials = (onlyWhenNarrowed = false): void => {
		const allTools = pi.getAllTools().map((tool) => tool.name);
		const disabledTools = disabled(allTools, staticRuleset);
		const currentTools = pi.getActiveTools();
		const activeTools = currentTools.filter(
			(toolName) =>
				(INTERNAL_PERMISSION_TOOLS.has(toolName) && service?.hasToolNameRule(toolName) !== true) ||
				!disabledTools.has(toolName),
		);
		if (onlyWhenNarrowed && activeTools.length === currentTools.length) return;
		pi.setActiveTools(activeTools);
	};

	// A host moves a live session to another preset (an attach naming one) by changing the flag, and a trust can be taken
	// back in another session of the project; the rules follow from the next tool call on, and a failed reload refuses
	// calls like session_start.
	const followPresetAndTrust = (cwd: string, agentDir?: string): void => {
		if (
			loadedPresetFlag === undefined ||
			(loadedPresetFlag.value === decisionPresetFlag() &&
				loadedPermissionFlag === pi.getFlag("permission") &&
				loadedProjectTrust === sessionProjectTrusted())
		) {
			return;
		}
		setupError = null;
		try {
			loadPermissionRules(cwd, agentDir, service ?? undefined);
		} catch (error) {
			setupError = getReason(error);
			if (cellSession) updateCellEnforcement(cellSession, staticRuleset, activePreset, true);
			return;
		}
		applyToolDenials(true);
	};

	const dispatchAuthorizer = createDispatchAuthorizer(
		pi,
		(ctx) => {
			attachWithoutSession(ctx);
			followPresetAndTrust(ctx.cwd, ctx.agentDir);
			return { service, parsers: parserRegistry, preset: activePreset, setupError };
		},
		(event, ctx, signal) => authorizeToolCall(event, ctx, signal),
	);

	/** Settles when the last permission prompt of a UI that shows one dialog is answered. */
	let promptTurn: Promise<void> = Promise.resolve();
	const authorizeToolCall = async (
		event: ToolCallEvent,
		ctx: ExtensionContext,
		dispatchSignal?: AbortSignal,
	): Promise<ToolCallEventResult | undefined> => {
		// A `tool_call` hook gets no signal argument, so its prompt ends with the turn: an abort releases a prompt
		// nobody answers (a child's dialog forwarded to a host that never shows it), senpi#6670. The dispatch (call)
		// signal does not replace the context's: the prompt runs under their union so a turn abort also ends it (senpi#6679).
		const signal = combinedToolCallSignal(dispatchSignal, ctx.signal);
		attachWithoutSession(ctx);
		followPresetAndTrust(ctx.cwd, ctx.agentDir);
		if (setupError !== null) {
			return { block: true, reason: `Permission setup failed: ${setupError}` };
		}
		// Pinned for this call: a preset change while it waits on a prompt must not move its reply
		// to another service or its decision to another preset.
		const activeService = service;
		const callPreset = activePreset;
		if (!activeService || !parserRegistry) {
			return undefined;
		}

		// Resolve the tool list lazily: getAllTools throws while the runtime initializes
		// (the shutdown regression fires a tool_call during load), and a tool the builtin
		// registry owns (bash, read, edit, write) never needs it, so it must run only for
		// a genuinely tool-owned parse.
		const getTools = () => pi.getAllTools();
		const toolOwnedRequests = parserRegistry.has(event.toolName)
			? undefined
			: toolOwnedPermissionRequests(getTools(), event.toolName, event.input, ctx.cwd);
		// Parsing preserves a path monitor's approved parent. Only rearming is
		// bookkeeping; path watches read file bytes and retain filesystem checks.
		if (
			INTERNAL_PERMISSION_TOOLS.has(event.toolName) &&
			!activeService.hasToolNameRule(event.toolName) &&
			(event.toolName === "monitor" ? event.input.action === "rearm" : toolOwnedRequests === undefined)
		) {
			return undefined;
		}
		// The parse reads path facts fetched off the host thread (senpi#4565); the decisions below reuse them.
		const facts = new PathFacts();
		const registry = parserRegistry;
		const permissionRequests = await decideWithPathFacts(
			() =>
				permissionRequestsFor(getTools, registry, event.toolName, event.input, ctx.cwd, facts, (name) =>
					activeService.hasToolNameRule(name),
				),
			facts,
		);
		const sessionID = ctx.sessionManager === undefined ? "" : ctx.sessionManager.getSessionId();
		// The MCP dispatch approval is keyed by the session; a runtime with no session decides MCP calls here only.
		const approve =
			ctx.sessionManager === undefined
				? undefined
				: await prepareMcpDispatchApproval(pi, event, ctx, dispatchAuthorizer);

		for (const permissionRequest of permissionRequests) {
			const request: Request = {
				id: nextRequestID(),
				sessionID,
				permission: permissionRequest.permission,
				...(permissionRequest.pathClass === undefined ? {} : { pathClass: permissionRequest.pathClass }),
				patterns: permissionRequest.patterns,
				always: permissionRequest.always,
				...(permissionRequest.originalPaths ? { originalPaths: permissionRequest.originalPaths } : {}),
				...(permissionRequest.widerAlways ? { widerAlways: permissionRequest.widerAlways } : {}),
				metadata: createRequestMetadata(event.toolName, event.input),
				tool: {
					callID: event.toolCallId,
					...(event.parentToolCallId === undefined ? {} : { parentCallID: event.parentToolCallId }),
				},
			};

			const auto =
				callPreset === "auto"
					? await decideAuto(event.toolName, event.input, permissionRequest, ctx.cwd)
					: undefined;
			const registered = Promise.withResolvers<"pending">();
			const askResultPromise = activeService
				.ask(request, {
					onPending: () => registered.resolve("pending"),
					autoApproveAsk: permissionRequest.autoApproveAsk ?? false,
					approveBlanketAsk: auto?.approveBlanketAsk ?? false,
					presetBound: callPreset === "auto",
					...(permissionRequest.ruleAliases ? { ruleAliases: permissionRequest.ruleAliases } : {}),
					...(permissionRequest.pathClass === undefined ? {} : { identityClass: permissionRequest.pathClass }),
					...(permissionRequest.executed ? { executed: permissionRequest.executed } : {}),
					facts,
				})
				.then(
					() => ({ ok: true as const }),
					(error: unknown) => ({ ok: false as const, error }),
				);
			// The decision can resolve path identities first, so the request may register after this point: wait for
			// whichever comes first, a decision without an ask or the pending request, before choosing how to answer.
			const isPending = (await Promise.race([askResultPromise, registered.promise])) === "pending";

			if (!isPending) {
				const askResult = await askResultPromise;
				if (!askResult.ok) {
					return {
						block: true,
						reason:
							askResult.error instanceof DeniedError
								? denyReason(askResult.error, activeSettingsManager, cliRuleset, request, activeService)
								: getReason(askResult.error),
					};
				}
				continue;
			}

			// Read at ask time: a labelled attach can record the refusal while this session is live. A runtime with no
			// session (a hand running tools for a remote loop) has no record to read; its opener's label still applies.
			const refusedByOpener =
				labelled || (ctx.sessionManager !== undefined && (await hasOpenerRefusal(ctx.sessionManager)));
			// senpi#7572: a run whose designated answerer is not connected has nobody to ask, now or when a raised prompt
			// is settled because that answerer left.
			const noAnswerer = (): boolean => ctx.ui.capabilities?.answerer === "absent";
			const noUI = (): ReturnType<typeof handleNoUI> =>
				handleNoUI(request, {
					emitEvent: (eventName, data) => {
						if (eventName !== "permission_asked") {
							pi.events.emit(eventName, data);
						}
					},
					presetBound: callPreset === "auto",
					refusedByOpener,
					noAnswerer: noAnswerer(),
				});
			if (ctx.hasUI && !refusedByOpener && !noAnswerer()) {
				const askUser = async (): Promise<void> => {
					const pending = activeService.list().filter((other) => other.sessionID === request.sessionID);
					// Another call's "Deny" or "Allow always" answered this one while it waited for its turn.
					if (!pending.some((other) => other.id === request.id)) return;
					// A stopped call takes only its own request with it: its dismissed prompt is no "Deny" of the user's.
					if (signal?.aborted) return activeService.withdraw(request.id);
					// A "Deny" refuses every other pending request of the session too (PendingRequests.reply).
					const shown = await showPermissionPrompt(ctx, request, signal, pending.length - 1);
					if (signal?.aborted && shown.reply === "reject") return activeService.withdraw(request.id);
					const reply = shown.reply === "reject" && shown.message === undefined && noAnswerer() ? noUI() : shown;
					activeService.reply(reply);
					if (reply.reply === "always") {
						const answered = reply.always ? { ...request, always: reply.always } : request;
						persistAlways(ctx.agentDir, ctx.cwd, answered, activeService);
					}
				};
				if (ctx.ui.capabilities?.singleDialog) {
					// A second prompt would dismiss the first, which reads as a "Deny" for both (senpi#9963).
					const turn = promptTurn.then(askUser);
					promptTurn = turn.catch(() => {});
					await turn;
				} else await askUser();
			} else {
				activeService.reply(noUI());
			}

			const askResult = await askResultPromise;
			if (!askResult.ok) {
				return {
					block: true,
					reason:
						askResult.error instanceof DeniedError
							? denyReason(askResult.error, activeSettingsManager, cliRuleset, request, activeService)
							: getReason(askResult.error),
				};
			}
		}

		approve?.();
		return undefined;
	};
	pi.on("tool_call", authorizeToolCall);
	pi.on("tool_result", (event) => forgetDispatchApproval(event.input));

	pi.on("session_shutdown", async (event, ctx) => {
		void event;
		if (cellSession === ctx.sessionManager) cellSession = undefined;
		retireAuthorizers.get(ctx.sessionManager)?.();
		retireAuthorizers.delete(ctx.sessionManager);
		retirePresetReaders.get(ctx.sessionManager)?.();
		retirePresetReaders.delete(ctx.sessionManager);
		retireCellAuthorizers.get(ctx.sessionManager)?.();
		retireCellAuthorizers.delete(ctx.sessionManager);

		if (!service) {
			return;
		}

		// The shared resolver outlives this extension generation, so its hold on the service is released
		// whatever persisting the answers or rejecting the open requests does.
		try {
			const approved = service.getSessionApproved();
			if (approved.length > 0) {
				appendApproved(ctx.agentDir, ctx.cwd, approved);
			}

			for (const pendingRequest of service.list()) {
				service.reply({ requestID: pendingRequest.id, reply: "reject" });
			}
		} finally {
			service.dispose();
		}
	});
}
