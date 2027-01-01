import { rulePermissionMatches } from "./tool-name-aliases.ts";
import { Wildcard } from "./wildcard.ts";
import { decideTarget, type Decision, type DecisionOptions, fullAccessAnswersAsks } from "./decide-target.ts";
import { createLocalEventEmitter, type PermissionEventEmitter } from "./events.ts";
import { decideExternalPaths } from "./external-spellings.ts";
import {
	type IdentityContext,
	type IdentityInput,
	identityMatcher,
	identityWanted,
	type KernelCanonical,
	PATH_PERMISSIONS,
	pathRulesOf,
	prepareIdentity,
} from "./identity-decision.ts";
import type { IdentityMatcher } from "./evaluate.ts";
import { createMountRewrite, readFirmlinks } from "./alias-detector.ts";
import {
	currentPathFacts,
	decideNowOrWithPathFacts,
	decideWithPathFacts,
	PathFacts,
	withPathFacts,
} from "./path-facts.ts";
import type { PathIdentityResolver } from "./path-identity-host.ts";
import { PendingRequests } from "./pending-requests.ts";
import { RuleIdentityCache, type RuleIdentityEntry } from "./rule-identity-cache.ts";
import { approvedFileVersion, approvedStoreRealPath, approvedStoreRests, loadApproved } from "./storage.ts";
import {
	type ActivePermissionPreset,
	DeniedError,
	type PermissionPresetLayer,
	type ReplyInput,
	type Request,
	type Rule,
	type Ruleset,
} from "./types.ts";

export type { IdentityInput, KernelCanonical } from "./identity-decision.ts";

type RequestInput = Omit<Request, "id"> & { id?: string };

/** Classes whose non-deny decision may have mutated the filesystem (M3): everything but the read-only ones. */
const READ_ONLY_PERMISSIONS: ReadonlySet<string> = new Set(["read", "list", "grep", "external_directory", "eval"]);
/** Permission classes that never carry a path target; rules under these names are not path rules. */
const NON_PATH_PERMISSION_CLASSES: ReadonlySet<string> = new Set(["bash", "external_directory", "eval"]);

function uniq(values: readonly string[]): string[] {
	return [...new Set(values)];
}

/** Core service for managing permission requests and rule evaluation */
export class PermissionService {
	private readonly pendingRequests: PendingRequests;
	/** The approved rules every session shares: the persisted store and the rules this service was seeded with. */
	private approved: Ruleset;
	/**
	 * The "Always" answers given to this service, keyed by the session (the request's `sessionID`) that
	 * answered, so one service serving several sessions never lets one session's answer approve another's call.
	 */
	private readonly answers = new Map<string, Rule[]>();
	/** The session whose reply is being applied; the pending-request callbacks below run inside `reply`. */
	private replyScope: string | undefined;
	private staticRuleset: Ruleset;
	private emitter: PermissionEventEmitter;
	private idCounter = 0;

	constructor(
		staticRuleset: Ruleset,
		approved: Ruleset,
		emitter: PermissionEventEmitter = createLocalEventEmitter(),
		preset?: ActivePermissionPreset,
		projectDir?: string,
		agentDir?: string,
		resolver?: PathIdentityResolver,
		/**
		 * The store's version from before `approved` was read, so a change since then is seen (senpi#8870), and whether the
		 * person trusted the project, which decides what a later read of the store may count.
		 */
		loadedAt?: { readonly version: string | undefined; readonly trustedByPerson: boolean },
	) {
		this.staticRuleset = [...staticRuleset];
		this.approved = [...approved];
		this.emitter = emitter;
		this.preset = preset;
		this.resolver = resolver;
		this.mountRewrite = createMountRewrite(readFirmlinks());
		this.ruleIdentities = new RuleIdentityCache(resolver, projectDir, () => this.pathRules(), emitter);
		this.ruleIdentities.fillAll();
		this.pendingRequests = new PendingRequests({
			emitter,
			approve: (rule) => this.remember(this.replyScope ?? "", rule),
			decide: (permission, pattern, options) => this.decide(permission, pattern, options, this.replyScope ?? ""),
		});
		this.projectDir = projectDir;
		this.agentDir = agentDir;
		this.protectedStorePath =
			agentDir !== undefined && projectDir !== undefined ? approvedStoreRealPath(agentDir, projectDir) : undefined;
		this.trustedByPerson = loadedAt?.trustedByPerson === true;
		if (loadedAt !== undefined) this.approvedVersion = loadedAt.version;
		else if (agentDir !== undefined && projectDir !== undefined)
			this.approvedVersion = approvedFileVersion(agentDir, projectDir);
		// The resolver is shared by every session of the process and outlives this service, so the
		// subscription is released by dispose(); an unreleased one keeps the service's emitter and
		// its extension generation reachable across every reload. It is taken last: a constructor that
		// throws earlier never hands out the service, so nothing could ever release it.
		this.releaseResolverState = resolver?.onState((event) => this.emitter.emitResolverState(event)) ?? (() => {});
	}

	private readonly preset?: ActivePermissionPreset;
	private readonly projectDir?: string;
	private readonly agentDir?: string;
	private readonly protectedStorePath?: string;
	private readonly trustedByPerson: boolean;
	private approvedVersion: string | undefined;
	private readonly resolver?: PathIdentityResolver;
	private readonly mountRewrite: (value: string) => string;
	private readonly ruleIdentities: RuleIdentityCache;
	private readonly releaseResolverState: () => void;

	/** Stops forwarding resolver state to this service's emitter; decisions keep working. */
	dispose(): void {
		this.releaseResolverState();
	}

	/** No preset: nothing collapses, and the layer is the most restrictive one (senpi#6918). */
	private get presetLayer(): PermissionPresetLayer {
		return this.preset?.layer ?? "project";
	}

	identityWanted(permission: string, rulePermission?: string): boolean {
		return identityWanted(this.resolver, [...this.staticRuleset, ...this.approvedFor()], permission, rulePermission);
	}

	private pathRules(): Rule[] {
		const rules = [...this.staticRuleset, ...this.approvedFor()];
		const pathRules = pathRulesOf(rules);
		const toolRules = rules.filter(
			(rule) =>
				rule.pattern !== "*" &&
				rule.permission !== "*" &&
				!PATH_PERMISSIONS.has(rule.permission) &&
				!NON_PATH_PERMISSION_CLASSES.has(rule.permission),
		);
		const seen = new Set<Rule>();
		return [...pathRules, ...toolRules].filter((rule) => !seen.has(rule) && seen.add(rule));
	}

	private remember(scope: string, rule: Rule): void {
		const answers = this.answers.get(scope);
		if (answers) answers.push(rule);
		else this.answers.set(scope, [rule]);
	}

	/** Takes over the answers the service before this one still holds; a re-read of the store leaves them alone. */
	carryAnswers(previous: PermissionService): void {
		for (const [scope, answers] of previous.answers) this.answers.set(scope, [...answers]);
	}

	/**
	 * These answers are in the project's store now, which every decision re-reads. Their copies here go, so that a rule
	 * a person removes from the store asks again in the session that gave the answer, too (senpi#8870).
	 */
	answersStored(rules: readonly Rule[]): void {
		const stored = new Set(rules.map((rule) => JSON.stringify([rule.permission, rule.pattern])));
		for (const [scope, answers] of this.answers)
			this.answers.set(
				scope,
				answers.filter((rule) => !stored.has(JSON.stringify([rule.permission, rule.pattern]))),
			);
	}

	/** While the project's store doesn't count, an answer has only the session that gave it to count in. */
	storeRests(): boolean {
		if (this.agentDir === undefined || this.projectDir === undefined) return false;
		return approvedStoreRests(this.agentDir, this.projectDir, this.trustedByPerson);
	}

	/** The shared approved rules, then the given session's answers; with no session, every session's answers. */
	private approvedFor(scope?: string): Rule[] {
		const answers = scope === undefined ? [...this.answers.values()].flat() : (this.answers.get(scope) ?? []);
		return [...this.approved, ...answers];
	}

	ruleIdentityState(pattern: string): RuleIdentityEntry {
		return this.ruleIdentities.stateOf(pattern);
	}

	ruleAliasBearing(pattern: string): boolean {
		return this.ruleIdentities.aliasBearing(pattern);
	}

	noteMutation(mutated?: string): void {
		this.ruleIdentities.noteMutation(mutated);
	}

	identitySettled(): Promise<void> {
		return this.ruleIdentities.settled();
	}

	prepareIdentity(
		permission: string,
		executed: readonly string[],
		cwd?: string,
		kernel?: KernelCanonical,
		rulePermission?: string,
	): IdentityInput | Promise<IdentityInput> {
		return prepareIdentity(this.identityContext, permission, executed, cwd, kernel, rulePermission);
	}

	private get identityContext(): IdentityContext {
		return {
			resolver: this.resolver,
			cache: this.ruleIdentities,
			mountRewrite: this.mountRewrite,
			identityWanted: (candidate, rulePermission) => this.identityWanted(candidate, rulePermission),
		};
	}

	/** Identity inputs by request id, so a refusal can name the layer of an identity-matched deny. */
	private readonly requestIdentities = new Map<string, IdentityInput>();

	requestIdentity(requestID: string): IdentityInput | undefined {
		return this.requestIdentities.get(requestID);
	}

	identityMatcher(permission: string, identity: IdentityInput | undefined): IdentityMatcher | undefined {
		const unavailable = this.resolver?.unavailable !== undefined;
		return identityMatcher(this.ruleIdentities, permission, identity, this.mountRewrite, unavailable);
	}

	/**
	 * An "Always" answer another open session just persisted is honored on this session's very next
	 * decision (senpi#2465): the approved store is re-read only when its mtime+size changed, and the
	 * re-read replaces the shared rules while keeping every session's own answers.
	 */
	private refreshApproved(): void {
		if (this.projectDir === undefined || this.agentDir === undefined) return;
		const version = approvedFileVersion(this.agentDir, this.projectDir);
		if (version === this.approvedVersion) return;
		this.approved = loadApproved(this.agentDir, this.projectDir, this.trustedByPerson);
		this.approvedVersion = version;
	}

	/**
	 * The one decision for a call, used when it is asked and again whenever an "Always" reply re-checks
	 * the requests still pending. External paths use last-match-wins separately for the absolute
	 * lexical path, physical-prefix spellings from the component walk and their proven on-disk case; the most restrictive
	 * decision wins (deny > ask > allow). More than 16 spellings or 40 hops asks instead.
	 * Raw originalPaths are display-only. Remembered approvals
	 * match the resolved target and cannot override a deny from any spelling.
	 * Without `presetBound` it is last-match-wins over every rule. With
	 * `presetBound` the preset's rules and the user's settings and CLI rules are evaluated apart and
	 * the more restrictive wins, so no configured rule, in any order or layer, can widen the preset;
	 * only an "Always" answer given in this or an earlier session (`permissions-approved.jsonl`,
	 * explicit consent for that pattern) can then turn a remaining ask into allow.
	 */
	private decide(
		permission: string,
		target: string | readonly string[],
		options: DecisionOptions,
		scope: string,
	): Rule["action"] {
		return this.dispatchDecision(permission, target, options, scope).action;
	}

	/**
	 * Share the decision and its relevant rules with the final dispatch fence. `scope` is the session
	 * the call belongs to (its requests' `sessionID`): only that session's answers can approve it.
	 * Without one, every session's answers count, which is one session's answers on a service that
	 * serves a single session; a caller deciding for one session of a shared service passes it.
	 */
	dispatchDecision(
		permission: string,
		target: string | readonly string[],
		options: DecisionOptions = {},
		scope?: string,
	): Decision {
		this.refreshApproved();
		const approved = this.approvedFor(scope);
		const facts = options.facts ?? currentPathFacts();
		const decision = withPathFacts(facts, () => {
			if (permission === "external_directory") {
				return decideExternalPaths(
					target,
					options.ruleAliases ?? [],
					(spelling, resolved, canonicalCase) =>
						this.decideTarget(
							approved,
							permission,
							spelling,
							options,
							resolved,
							spelling !== resolved,
							canonicalCase,
						),
					this.allowsEveryExternalPath(approved, options),
				);
			}
			return this.decideTarget(approved, permission, options.ruleAliases ?? target, options);
		});
		// A decision that read a fact not fetched yet is incomplete: it may deny, never allow (senpi#4565).
		return facts.incomplete && decision.action === "allow" ? { action: "ask", rules: decision.rules } : decision;
	}

	/**
	 * Whether the rules allow any external path at all. Where full access answers the asks, only a deny rule could decide
	 * otherwise. Elsewhere every rule that covers `external_directory` has to allow, and one of them has to cover every
	 * path, since a path no rule matches is asked for. This says nothing about the approvals store: `decideTarget` refuses
	 * it (`protectedStorePath`) whatever the rules say.
	 */
	private allowsEveryExternalPath(approved: Ruleset, options: DecisionOptions): boolean {
		const rules = [...this.staticRuleset, ...approved].filter((rule) =>
			rulePermissionMatches("external_directory", rule.permission),
		);
		if (fullAccessAnswersAsks(this.preset?.name, this.presetLayer, options))
			return rules.every((rule) => rule.action !== "deny");
		return rules.every((rule) => rule.action === "allow") && rules.some((rule) => rule.pattern === "*");
	}

	private decideTarget(
		approved: Ruleset,
		permission: string,
		target: string | readonly string[],
		options: DecisionOptions,
		approvedTarget = target,
		preserveAncestry = false,
		canonicalCase?: (value: string) => string,
	): Decision {
		const context = {
			staticRuleset: this.staticRuleset,
			approved,
			preset: this.preset?.name,
			presetLayer: this.presetLayer,
			protectedStorePath: this.protectedStorePath,
			identityMatcher: (candidate: string, identity: IdentityInput | undefined) =>
				this.identityMatcher(candidate, identity),
		};
		return decideTarget(context, permission, target, options, approvedTarget, preserveAncestry, canonicalCase);
	}

	/** Whether a rule written under the tool's own name asks or denies; checked at the call in addition to its class request. */
	hasToolNameRule(toolName: string): boolean {
		return this.staticRuleset.some(
			(rule) =>
				(rule.action === "deny" || rule.action === "ask") &&
				rule.permission !== "*" &&
				rulePermissionMatches(toolName, rule.permission),
		);
	}

	/**
	 * Whether any rule this service decides with (settings, CLI, persisted and this run's answers) could deny one of
	 * `permissions`: a walk with none skips the per-entry check.
	 */
	hasDenyRule(permissions: readonly string[]): boolean {
		return [...this.staticRuleset, ...this.approvedFor()].some(
			(rule) =>
				rule.action === "deny" && permissions.some((permission) => Wildcard.match(permission, rule.permission)),
		);
	}

	/** Request permission for a tool call. Resolves if allowed, throws on denial. */
	async ask(
		request: RequestInput,
		{
			autoApproveAsk = false,
			approveBlanketAsk = false,
			presetBound = false,
			ruleAliases,
			identityClass,
			executed,
			onPending,
			facts = new PathFacts(),
		}: {
			readonly autoApproveAsk?: boolean;
			readonly approveBlanketAsk?: boolean;
			/**
			 * Decide as the more restrictive of the preset's decision and the user's (deny > ask > allow),
			 * so no user rule, in any order or layer, can widen the preset.
			 */
			readonly presetBound?: boolean;
			readonly ruleAliases?: readonly string[];
			/** The path class this own-name request was copied from (read, edit, list or grep). */
			readonly identityClass?: string;
			/** The strings the tool opens (design 6.2): matched literally as aliases and by identity. */
			readonly executed?: readonly string[];
			/** Called once the request is registered as pending: the decision is `ask` and needs a reply. */
			readonly onPending?: () => void;
			/** The call's path facts; the decision fetches whatever it still misses off the host thread (senpi#4565). */
			readonly facts?: PathFacts;
		} = {},
	): Promise<void> {
		const info: Request = {
			...request,
			id: request.id ?? this.nextRequestID(),
		};

		const deniedPatterns: string[] = [];
		let needsAsk = false;

		// The identity route is taken only with a path-class rule present (R3-H2); every resolver failure
		// becomes `unresolvable` here and never a thrown error. Executed strings travel as ruleAliases only,
		// so the written pattern stays the displayed and denied one (N8, N9).
		let identity: IdentityInput | undefined;
		const identityPermission = identityClass ?? info.permission;
		if (executed && executed.length > 0 && this.identityWanted(identityPermission, info.permission)) {
			try {
				identity = await this.prepareIdentity(
					identityPermission,
					executed,
					this.projectDir,
					undefined,
					info.permission,
				);
			} catch (error) {
				identity = { canonical: [], unresolvable: (error as { code?: string }).code ?? "EUNKNOWN" };
			}
		}
		if (identity) this.requestIdentities.set(info.id, identity);
		const options: DecisionOptions = {
			approveBlanketAsk,
			autoApproveAsk,
			presetBound,
			ruleAliases,
			...(identityClass === undefined ? {} : { identityClass }),
			originalPaths: info.originalPaths,
			...(identity ? { identity } : {}),
			facts,
		};
		const decideAll = () =>
			info.patterns.map((pattern) => {
				const aliases =
					executed && executed.length > 0 ? uniq([...(ruleAliases ?? [pattern]), ...executed]) : ruleAliases;
				return {
					pattern,
					action: this.decide(info.permission, pattern, { ...options, ruleAliases: aliases }, info.sessionID),
				};
			});
		// A decision that reads no path fact (or only prefetched ones) stays synchronous, so its request registers
		// before `ask` first yields; one that misses a fact waits for it off the host thread (senpi#4565).
		const decided = decideNowOrWithPathFacts(decideAll, facts) ?? (await decideWithPathFacts(decideAll, facts));
		for (const { pattern, action } of decided) {
			if (action === "deny") {
				deniedPatterns.push(pattern);
				continue;
			}
			if (action === "ask") needsAsk = true;
		}

		if (deniedPatterns.length > 0) {
			this.requestIdentities.delete(info.id);
			throw new DeniedError(deniedPatterns, identity);
		}

		if (!READ_ONLY_PERMISSIONS.has(info.permission)) {
			if (executed && executed.length > 0) for (const value of executed) this.noteMutation(value);
			else this.noteMutation();
		}

		if (!needsAsk) {
			this.requestIdentities.delete(info.id);
			this.emitter.emitReplied(info.id, info.sessionID, "allow");
			return;
		}

		const pendingPromise = this.pendingRequests
			.register(info, options)
			.finally(() => this.requestIdentities.delete(info.id));

		this.emitter.emitAsked(info);
		onPending?.();

		await pendingPromise;
	}

	/** Ends one pending request without an answer (see {@link PendingRequests.withdraw}). */
	withdraw(requestID: string): void {
		this.pendingRequests.withdraw(requestID);
	}

	/** Reply to a pending permission request; an "Always" answer is remembered for the request's session only. */
	reply(input: ReplyInput): void {
		this.replyScope = this.pendingRequests.list().find((request) => request.id === input.requestID)?.sessionID;
		try {
			this.pendingRequests.reply(input);
		} finally {
			this.replyScope = undefined;
		}
	}

	/** List all pending permission requests */
	list(): Request[] {
		return this.pendingRequests.list();
	}

	/** Get the current approved ruleset: the shared rules, then every session's answers. */
	getApproved(): Ruleset {
		return this.approvedFor().map((rule) => ({ ...rule }));
	}

	/**
	 * The answers given to this service (every session's), kept apart from the shared rules: a refresh
	 * that grows or shrinks the persisted store never duplicates or drops them.
	 */
	getSessionApproved(): Ruleset {
		return [...this.answers.values()].flat().map((rule) => ({ ...rule }));
	}

	private nextRequestID(): string {
		this.idCounter += 1;
		return `permission-${this.idCounter}`;
	}
}
