import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getAgentDir } from "../../../src/config.ts";
import { decideTarget } from "../../../src/core/extensions/builtin/permission-system/decide-target.ts";
import permissionSystemExtension from "../../../src/core/extensions/builtin/permission-system/index.ts";
import {
	type DecisionPresetOverride,
	readDecisionPresetOrigin,
	readDecisionPresetOverride,
	registerDecisionPresetOverride,
} from "../../../src/core/extensions/builtin/permission-system/preset-registry.ts";
import { loadPermissionSettings } from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import type {
	PermissionConfig,
	PermissionPresetName,
	Ruleset,
} from "../../../src/core/extensions/builtin/permission-system/types.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { applyClientPermissionMode, clientPresetOriginOf } from "../../../src/core/permission-mode.ts";

type Loaded = ReturnType<typeof loadPermissionSettings>;

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function load(options: {
	readonly globalPermission?: PermissionConfig;
	readonly globalPreset?: PermissionPresetName;
	readonly preset: PermissionPresetName;
	readonly followed: boolean;
}): Loaded {
	const projectDir = mkdtempSync(join(tmpdir(), "senpi-13119-followed-"));
	dirs.push(projectDir);
	const agentDir = join(projectDir, "agent");
	mkdirSync(agentDir, { recursive: true });
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({
			...(options.globalPermission === undefined ? {} : { permission: options.globalPermission }),
			...(options.globalPreset === undefined ? {} : { permissionPreset: options.globalPreset }),
		}),
	);
	const settingsManager = SettingsManager.create(projectDir, agentDir);
	return loadPermissionSettings(settingsManager, [], projectDir, options.preset, agentDir, true, options.followed);
}

/** A live-session stub the decision registry and the permission extension's two lines can read. */
function sessionStub(options: { readonly child: boolean }): Parameters<typeof applyClientPermissionMode>[0] {
	const header = options.child
		? { spawnedBy: { parentSessionId: "parent", rootSessionId: "parent", taskId: "task" } }
		: {};
	const entries: unknown[] = [];
	const session = {
		sessionManager: {
			getHeader: () => header,
			getSessionId: () => (options.child ? "child" : "root"),
			peekHistory: () => entries,
			appendCustomEntry: (customType: string, data: unknown) => {
				entries.push({ type: "custom", customType, data });
			},
		},
		settingsManager: {} as never,
		extensionRunner: {
			emitBusEvent: () => {},
			getFlagValues: () => new Map<string, boolean | string>(),
		},
	};
	return session as unknown as Parameters<typeof applyClientPermissionMode>[0];
}

/** The two lines `index.ts` computes its merge inputs from, kept in step with it by construction. */
function mergeInputs(session: Parameters<typeof readDecisionPresetOrigin>[0], configured?: PermissionPresetName) {
	return {
		preset: readDecisionPresetOverride(session) ?? configured ?? ("full-access" as PermissionPresetName),
		followed: readDecisionPresetOrigin(session) === "parent",
	};
}

function decide(loaded: Loaded, command: string) {
	return decideTarget(
		{
			staticRuleset: loaded.staticRuleset,
			approved: [] as Ruleset,
			preset: loaded.preset,
			presetLayer: loaded.presetLayer,
			presetFollowed: loaded.presetFollowed,
			protectedStorePath: undefined,
			identityMatcher: () => undefined,
		},
		"bash",
		command,
		{},
	).action;
}

describe("a followed parent preset never loosens the child's own rules (omo#13119)", () => {
	it("keeps the child's allow over a followed preset that would ask", () => {
		const loaded = load({
			globalPermission: { bash: { "git status": "allow" } },
			preset: "ask",
			followed: true,
		});

		expect(decide(loaded, "git status")).toBe("allow");
	});

	it("keeps the child's deny over a followed preset that would allow it", () => {
		const loaded = load({
			globalPermission: { bash: { "rm -rf *": "deny" } },
			preset: "workspace",
			followed: true,
		});

		expect(decide(loaded, "rm -rf node_modules")).toBe("deny");
	});

	it("does not let a followed Full access collapse the child's ask", () => {
		const loaded = load({
			globalPermission: { bash: { "git push *": "ask" } },
			preset: "full-access",
			followed: true,
		});

		expect(decide(loaded, "git push origin main")).toBe("ask");
	});

	it("keeps the child's deny under a followed Full access", () => {
		const loaded = load({
			globalPermission: { bash: { "git push *": "deny" } },
			preset: "full-access",
			followed: true,
		});

		expect(decide(loaded, "git push origin main")).toBe("deny");
	});
});

describe("an operator's own preset keeps its precedence (omo#13119 control)", () => {
	it("still lets the operator's ask preset ask over the child's allow", () => {
		const loaded = load({
			globalPermission: { bash: { "git status": "allow" } },
			preset: "ask",
			followed: false,
		});

		expect(decide(loaded, "git status")).toBe("ask");
	});

	it("still lets the operator's Full access collapse the child's ask", () => {
		const loaded = load({
			globalPermission: { bash: { "git push *": "ask" } },
			preset: "full-access",
			followed: false,
		});

		expect(decide(loaded, "git push origin main")).toBe("allow");
	});
});

describe("only a followed parent mode lowers under the child's settings (omo#13119 provenance)", () => {
	it("keeps the delegated-origin default above the configured preset", () => {
		const session = sessionStub({ child: false });
		const key = session.sessionManager;
		registerDecisionPresetOverride(key, () => ({ preset: "ask", origin: "delegated" }));

		const inputs = mergeInputs(key, "full-access");
		expect(inputs.followed).toBe(false);

		// The delegated default is not a mode this session follows: it must still outrank a configured
		// Full access, or a delegated turn would run a call that used to ask.
		const loaded = load({ globalPreset: "full-access", ...inputs });
		expect(loaded.presetFollowed).toBe(false);
		expect(decide(loaded, "deploy production")).toBe("ask");
	});

	it("keeps the no-live-parent ask above the configured preset", () => {
		const session = sessionStub({ child: false });
		const key = session.sessionManager;
		registerDecisionPresetOverride(key, () => ({ preset: "ask", origin: "fallback" }));

		const loaded = load({ globalPreset: "full-access", ...mergeInputs(key, "full-access") });
		expect(loaded.presetFollowed).toBe(false);
		expect(decide(loaded, "deploy production")).toBe("ask");
	});

	it("treats a parent mode delivered over RPC to a child as followed", () => {
		const session = sessionStub({ child: true });
		expect(clientPresetOriginOf(session)).toBe("parent");

		applyClientPermissionMode(session, "full-access", {
			announce: false,
			origin: clientPresetOriginOf(session),
		});

		const inputs = mergeInputs(session.sessionManager, "full-access");
		expect(inputs.preset).toBe("full-access");
		expect(inputs.followed).toBe(true);

		const loaded = load({ globalPermission: { bash: { "git push *": "ask" } }, ...inputs });
		expect(loaded.presetFollowed).toBe(true);
		expect(decide(loaded, "git push origin main")).toBe("ask");
	});

	it("keeps a root session's client-named preset at operator precedence", () => {
		const session = sessionStub({ child: false });
		expect(clientPresetOriginOf(session)).toBe("client");

		applyClientPermissionMode(session, "full-access", {
			announce: false,
			origin: clientPresetOriginOf(session),
		});

		const inputs = mergeInputs(session.sessionManager, "full-access");
		expect(inputs.followed).toBe(false);

		const loaded = load({ globalPermission: { bash: { "git push *": "ask" } }, ...inputs });
		expect(decide(loaded, "git push origin main")).toBe("allow");
	});
});

/** A minimal ExtensionAPI: the handlers permission-system registers, and the flags they read. */
function extensionPi(): Map<string, Array<(...args: unknown[]) => unknown>> {
	const handlers = new Map<string, Array<(...args: unknown[]) => unknown>>();
	const pi = {
		on: (event: string, handler: (...args: unknown[]) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerFlag: () => {},
		getFlag: () => undefined,
		getAllTools: () => [],
		getActiveTools: () => [],
		setActiveTools: () => {},
		registerFilesystemPolicy: () => {},
		sessionContext: undefined,
		events: { emit: () => {} },
	};
	permissionSystemExtension(pi as unknown as ExtensionAPI);
	return handlers;
}

describe("a same-name origin transition reloads the rules (omo#13119 lifecycle)", () => {
	it("reloads when a fallback ask becomes a parent-origin ask", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-13119-origin-cache-"));
		dirs.push(dir);
		// The extension reads its global settings from the session's agent dir, the quarantined one under test.
		const settingsPath = join(getAgentDir(), "settings.json");
		const previousSettings = (() => {
			try {
				return readFileSync(settingsPath, "utf8");
			} catch {
				return undefined;
			}
		})();
		writeFileSync(settingsPath, JSON.stringify({ permissionPreset: "full-access" }));
		try {
			const handlers = extensionPi();
			const sessionManager = SessionManager.inMemory(dir, {
				spawnedBy: { parentSessionId: "parent", rootSessionId: "parent", taskId: "task" },
			});
			const ctx = {
				cwd: dir,
				agentDir: getAgentDir(),
				sessionManager,
				isProjectTrusted: () => true,
				hasUI: false,
				ui: { notify: () => {}, capabilities: { answerer: "absent" } },
				signal: undefined,
			};

			let override: DecisionPresetOverride | undefined = { preset: "ask", origin: "fallback" };
			registerDecisionPresetOverride(sessionManager, () => override);

			await handlers.get("session_start")?.[0]?.({ type: "session_start", reason: "startup" }, ctx);

			const call = (toolCallId: string) =>
				handlers.get("tool_call")?.[0]?.(
					{ type: "tool_call", toolName: "bash", input: { command: "git status" }, toolCallId },
					ctx,
				) as Promise<unknown>;

			// A fallback ask is not followed: it outranks the session's own Full access, so the call asks (blocks headless).
			expect(await call("call-1")).toMatchObject({ block: true });

			// Same preset name, now the parent's own mode: the rules must reload at followed precedence.
			override = { preset: "ask", origin: "parent" };
			expect(await call("call-2")).toBeUndefined();
		} finally {
			if (previousSettings === undefined) {
				rmSync(settingsPath, { force: true });
			} else {
				writeFileSync(settingsPath, previousSettings);
			}
		}
	});
});
