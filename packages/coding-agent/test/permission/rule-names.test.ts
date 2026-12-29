import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import senpiCodemode from "../../../senpi-codemode/src/index.ts";
import { PERMISSION_PRESET_NAMES } from "../../src/core/extensions/builtin/permission-system/cli.ts";
import permissionSystemExtension from "../../src/core/extensions/builtin/permission-system/index.ts";
import {
	fromConfig,
	rulesFromEntries,
	suggestRuleName,
} from "../../src/core/extensions/builtin/permission-system/config.ts";
import { evaluate } from "../../src/core/extensions/builtin/permission-system/evaluate.ts";
import terminalExtension from "../../src/core/extensions/builtin/terminal/extension.ts";
import { INTERNAL_PERMISSION_TOOLS } from "../../src/core/extensions/builtin/permission-system/internal-tools.ts";
import { loadPermissionSettings } from "../../src/core/extensions/builtin/permission-system/settings.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { noticeText } from "../../src/core/extensions/builtin/permission-system/notice-text.ts";
import { PermissionService } from "../../src/core/extensions/builtin/permission-system/service.ts";
import { createHarness, createTestUiContext, type Harness } from "../suite/harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

interface SessionOptions {
	readonly settings?: Record<string, unknown>;
	readonly settingsContent?: string;
	readonly cliPermission?: string;
	readonly projectPermission?: Record<string, unknown>;
	readonly projectTrusted?: boolean;
	readonly extraFactories?: readonly ((pi: import("../../src/core/extensions/types.ts").ExtensionAPI) => void)[];
	readonly cwd?: string;
	readonly allowedToolNames?: readonly string[];
	readonly activeTools?: readonly string[];
	readonly spawnedBy?: { readonly parentSessionId: string; readonly rootSessionId: string; readonly taskId: string };
}

async function openSession(options: SessionOptions = {}) {
	const notices: string[] = [];
	const harness = await createHarness({
		extensionFactories: [permissionSystemExtension, ...(options.extraFactories ?? [])],
		fileSettings: true,
		settingsContent: options.settingsContent ?? JSON.stringify(options.settings ?? {}),
		...(options.cliPermission === undefined
			? {}
			: { extensionFlagValues: new Map([["permission", options.cliPermission]]) }),
		...(options.projectTrusted === undefined ? {} : { projectTrusted: options.projectTrusted }),
		...(options.cwd === undefined ? {} : { cwd: options.cwd }),
		...(options.allowedToolNames === undefined ? {} : { allowedToolNames: [...options.allowedToolNames] }),
		...(options.spawnedBy === undefined
			? {}
			: { sessionManager: SessionManager.inMemory(undefined, { spawnedBy: options.spawnedBy }) }),
	});
	harnesses.push(harness);
	const cwd = options.cwd ?? harness.session.cwd;
	mkdirSync(join(cwd, "secret"), { recursive: true });
	writeFileSync(join(cwd, "secret", "hidden-name.txt"), "x\n");
	writeFileSync(join(cwd, "secret", "existing.txt"), "before\n");
	if (options.projectPermission !== undefined) {
		mkdirSync(join(cwd, ".senpi"), { recursive: true });
		writeFileSync(join(cwd, ".senpi", "settings.json"), JSON.stringify({ permission: options.projectPermission }));
	}
	const ui = createTestUiContext();
	await harness.session.bindExtensions({
		uiContext: { ...ui, notify: (message: string) => notices.push(message) },
	});
	const active = [...(options.activeTools ?? ["read", "write", "edit", "ls", "find", "glob", "grep"])];
	if (options.activeTools === undefined && harness.session.getAllTools().some((tool) => tool.name === "eval")) {
		active.push("eval");
	}
	harness.session.setActiveToolsByName(active);
	return { harness, notices, cwd };
}

async function runTool(
	harness: Harness,
	name: string,
	args: Record<string, unknown>,
): Promise<{ readonly text: string; readonly threw: boolean }> {
	try {
		const result = await harness.session.executeTool(name, args);
		return { text: result.content.map((part) => (part.type === "text" ? part.text : "")).join(""), threw: false };
	} catch (error) {
		return { text: error instanceof Error ? error.message : String(error), threw: true };
	}
}

describe("rules may use the tools' names", () => {
	it("write full deny refuses the write tool and the whole edit class; control writes", async () => {
		const denied = await openSession({ settings: { permission: { write: "deny" } } });
		const write = await runTool(denied.harness, "write", {
			path: join(denied.cwd, "secret", "new.txt"),
			content: "x",
		});
		expect(write.threw).toBe(true);
		expect(write.text).toContain("Denied by global permission rule write:* = deny");
		expect(existsSync(join(denied.cwd, "secret", "new.txt"))).toBe(false);
		const edit = await runTool(denied.harness, "edit", {
			path: join(denied.cwd, "secret", "existing.txt"),
			edits: [{ oldText: "before", newText: "after" }],
		});
		expect(edit.threw).toBe(true);
		expect(readFileSync(join(denied.cwd, "secret", "existing.txt"), "utf8")).toBe("before\n");

		const control = await openSession();
		const allowed = await runTool(control.harness, "write", {
			path: join(control.cwd, "secret", "new.txt"),
			content: "allowed",
		});
		expect(allowed.threw).toBe(false);
		expect(readFileSync(join(control.cwd, "secret", "new.txt"), "utf8")).toBe("allowed");
	});

	it("write with a path refuses matching write and edit calls, names the written rule, and allows another path", async () => {
		const session = await openSession({ settings: { permission: { write: { "*secret*": "deny" } } } });
		const denied = await runTool(session.harness, "write", {
			path: join(session.cwd, "secret", "new.txt"),
			content: "x",
		});
		expect(denied.threw).toBe(true);
		expect(denied.text).toContain("write:*secret* = deny");
		const edit = await runTool(session.harness, "edit", {
			path: join(session.cwd, "secret", "existing.txt"),
			edits: [{ oldText: "before", newText: "after" }],
		});
		expect(edit.threw).toBe(true);
		const allowed = await runTool(session.harness, "write", {
			path: join(session.cwd, "allowed.txt"),
			content: "ok",
		});
		expect(allowed.threw).toBe(false);
		expect(readFileSync(join(session.cwd, "allowed.txt"), "utf8")).toBe("ok");
	});

	it("ls with a path refuses the matching ls call; a full deny refuses ls; ls alone under glob deny still runs", async () => {
		const pathDenied = await openSession({ settings: { permission: { ls: { "*secret*": "deny" } } } });
		const ls = await runTool(pathDenied.harness, "ls", { path: join(pathDenied.cwd, "secret") });
		expect(ls.threw).toBe(true);
		expect(ls.text).toContain("ls:*secret* = deny");
		const lsControl = await runTool(pathDenied.harness, "ls", { path: pathDenied.cwd });
		expect(lsControl.threw).toBe(false);

		const fullDenied = await openSession({ settings: { permission: { ls: "deny" } } });
		const fullLs = await runTool(fullDenied.harness, "ls", { path: join(fullDenied.cwd, "secret") });
		expect(fullLs.threw).toBe(true);
		expect(fullLs.text).toContain("ls:* = deny");

		const globOnly = await openSession({ settings: { permission: { glob: "deny" } } });
		const otherTool = await runTool(globOnly.harness, "ls", { path: join(globOnly.cwd, "secret") });
		expect(otherTool.threw).toBe(false);
	});

	it("a full deny of glob, find or ls stays on that tool; a path or ask counts for list; write counts for edit", () => {
		expect(fromConfig({ glob: "deny" })).toEqual([{ permission: "glob", pattern: "*", action: "deny" }]);
		expect(fromConfig({ find: "deny" })).toEqual([{ permission: "find", pattern: "*", action: "deny" }]);
		expect(fromConfig({ ls: "deny" })).toEqual([{ permission: "ls", pattern: "*", action: "deny" }]);
		expect(fromConfig({ glob: { "*secret*": "deny" } })).toEqual([
			{ permission: "list", pattern: "*secret*", action: "deny", writtenPermission: "glob" },
		]);
		expect(fromConfig({ find: "ask" })).toEqual([
			{ permission: "list", pattern: "*", action: "ask", writtenPermission: "find" },
		]);
		expect(fromConfig({ ls: "ask" })).toEqual([
			{ permission: "list", pattern: "*", action: "ask", writtenPermission: "ls" },
		]);
		expect(fromConfig({ write: "ask" })).toEqual([
			{ permission: "edit", pattern: "*", action: "ask", writtenPermission: "write" },
		]);
		expect(evaluate("edit", "secret/x", fromConfig({ write: "ask" })).action).toBe("ask");
	});

	it("allow under write is ignored with a notice and widens nothing", async () => {
		const notices: string[] = [];
		const rules = fromConfig({ write: "allow" }, undefined, {
			onAliasAllowIgnored: (entry) => notices.push(entry.permission + " -> " + entry.target),
		});
		expect(rules).toEqual([]);
		expect(notices).toEqual(["write -> edit"]);
		const session = await openSession({
			settings: { permissionPreset: "ask", permission: { write: "allow" } },
		});
		expect(session.notices.some((message) => message.includes("use edit"))).toBe(true);
		expect(fromConfig({ write: "allow" })).toEqual([]);
	});

	it("edit allow and write deny together: the stricter one wins in both orders, in settings and through the call", async () => {
		for (const settings of [
			{ permission: { edit: "allow", write: "deny" } },
			{ permission: { write: "deny", edit: "allow" } },
		]) {
			const session = await openSession({ settings });
			const write = await runTool(session.harness, "write", {
				path: join(session.cwd, "secret", "new.txt"),
				content: "x",
			});
			expect(write.threw).toBe(true);
			expect(existsSync(join(session.cwd, "secret", "new.txt"))).toBe(false);
		}
	});

	it("an unknown name warns at the start with a suggestion; MCP and extension tool names do not warn", async () => {
		const typo = await openSession({ settings: { permission: { wirte: "deny" } } });
		expect(typo.notices).toContain(
			'Rule "wirte: deny" may not be in effect: senpi knows no tool or permission with this name. Did you mean "write"?',
		);
		const mcp = await openSession({ settings: { permission: { mcp_unstarted_server_lookup: "deny" } } });
		expect(mcp.notices.filter((message) => message.includes("not in effect"))).toEqual([]);
		const extension = await openSession({
			settings: { permission: { probeext: "deny" } },
			extraFactories: [
				(pi) => {
					pi.registerTool({
						name: "probeext",
						label: "Probe",
						description: "Probe extension tool",
						parameters: Type.Object({}),
						execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }),
					});
				},
			],
		});
		expect(extension.notices.filter((message) => message.includes("not in effect"))).toEqual([]);
		const cli = await openSession({ cliPermission: "wirte=deny" });
		expect(cli.notices).toContain(
			'Rule "wirte: deny" may not be in effect: senpi knows no tool or permission with this name. Did you mean "write"?',
		);
	});

	it("an untrusted project write allow cannot widen the person's edit deny", async () => {
		const session = await openSession({
			settings: { permission: { edit: "deny" } },
			projectPermission: { write: "allow" },
			projectTrusted: false,
		});
		const write = await runTool(session.harness, "write", {
			path: join(session.cwd, "secret", "new.txt"),
			content: "x",
		});
		expect(write.threw).toBe(true);
		expect(existsSync(join(session.cwd, "secret", "new.txt"))).toBe(false);
	});

	it("command line and project rules under tool names refuse at the call", async () => {
		const commandLine = await openSession({ cliPermission: "write=deny" });
		const cliWrite = await runTool(commandLine.harness, "write", {
			path: join(commandLine.cwd, "secret", "new.txt"),
			content: "x",
		});
		expect(cliWrite.threw).toBe(true);
		expect(cliWrite.text).toContain("write:* = deny");
		const project = await openSession({ projectPermission: { ls: "deny" } });
		const projectLs = await runTool(project.harness, "ls", { path: join(project.cwd, "secret") });
		expect(projectLs.threw).toBe(true);
		expect(projectLs.text).toContain("ls:* = deny");
	});

	it("a rule named write refuses the write tool inside an eval cell", async () => {
		const denied = await openSession({
			settings: { permission: { write: { "*secret*": "deny" } } },
			extraFactories: [senpiCodemode],
		});
		const cell = await runTool(denied.harness, "eval", {
			language: "js",
			summary: "write from a cell",
			code: 'const r = await tool.write({ path: "secret/from-cell.txt", content: "x" }).catch((e) => String(e)); return r;',
		});
		expect(cell.text).toContain("write:*secret* = deny");
		expect(existsSync(join(denied.cwd, "secret", "from-cell.txt"))).toBe(false);

		const control = await openSession({
			extraFactories: [senpiCodemode],
		});
		const controlCell = await runTool(control.harness, "eval", {
			language: "js",
			summary: "control write from a cell",
			code: 'const r = await tool.write({ path: "secret/from-cell.txt", content: "ok" }); return JSON.stringify(r);',
		});
		expect(controlCell.threw).toBe(false);
		expect(readFileSync(join(control.cwd, "secret", "from-cell.txt"), "utf8")).toBe("ok");
	});

	it("a rule under monitor or bash_input refuses that tool at the call", () => {
		const rules = rulesFromEntries([
			{ permission: "monitor", pattern: "*", value: "deny" },
			{ permission: "bash_input", pattern: "*", value: "deny" },
		]);
		expect(rules).toEqual([
			{ permission: "monitor", pattern: "*", action: "deny" },
			{ permission: "bash_input", pattern: "*", action: "deny" },
		]);
	});

	it("a rule under monitor or bash_input refuses that tool at the real call", async () => {
		const session = await openSession({
			settings: { permission: { monitor: { "*secret*": "deny" }, bash_input: { "echo *": "deny" } } },
			extraFactories: [
				(pi) => {
					pi.registerTool({
						name: "monitor",
						label: "Monitor",
						description: "Fake monitor",
						parameters: Type.Object({ path: Type.String(), action: Type.Optional(Type.String()) }),
						execute: async () => ({ content: [{ type: "text", text: "monitor ran" }], details: {} }),
					});
					pi.registerTool({
						name: "bash_input",
						label: "Bash input",
						description: "Fake bash_input",
						parameters: Type.Object({ input: Type.String() }),
						execute: async () => ({ content: [{ type: "text", text: "bash_input ran" }], details: {} }),
					});
				},
			],
		});
		session.harness.session.setActiveToolsByName([
			...session.harness.session.getActiveToolNames(),
			"monitor",
			"bash_input",
		]);
		const monitor = await runTool(session.harness, "monitor", {
			path: join(session.cwd, "secret", "hidden-name.txt"),
			action: "watch",
		});
		expect(monitor.threw).toBe(true);
		expect(monitor.text).toContain("monitor:*secret* = deny");
		const bashInput = await runTool(session.harness, "bash_input", { input: "echo hi" });
		expect(bashInput.threw).toBe(true);
		expect(bashInput.text).toContain("bash_input:echo * = deny");
	});

	it("a rule under the name of a tool that asks for no permission holds at the call and in a cell", async () => {
		const ran: string[] = [];
		const quietTools = (pi: import("../../src/core/extensions/types.ts").ExtensionAPI): void => {
			for (const name of ["todo", "quiet_probe"]) {
				pi.registerTool({
					name,
					label: name,
					description: "A tool whose call names no permission",
					parameters: Type.Object({}),
					// The real todo declares no parser; an extension's tool may declare one that names nothing.
					...(name === "todo" ? {} : { permissionParser: () => [] }),
					execute: async () => {
						ran.push(name);
						return { content: [{ type: "text", text: name + " ran" }], details: {} };
					},
				});
			}
		};
		const open = async (permission: Record<string, unknown>) => {
			const session = await openSession({ settings: { permission }, extraFactories: [senpiCodemode, quietTools] });
			session.harness.session.setActiveToolsByName([
				...session.harness.session.getActiveToolNames(),
				"todo",
				"quiet_probe",
			]);
			return session;
		};
		const cell = {
			language: "js",
			summary: "call both tools",
			code: "const say = (e) => String(e); return [await tool.todo({}).catch(say), await tool.quiet_probe({}).catch(say)].map((r) => JSON.stringify(r)).join();",
		};
		const denied = await open({ todo: "deny", "quiet_*": "deny" });
		expect((await runTool(denied.harness, "todo", {})).text).toContain("todo:* = deny");
		expect((await runTool(denied.harness, "quiet_probe", {})).text).toContain("quiet_*:* = deny");
		const deniedCell = await runTool(denied.harness, "eval", cell);
		expect(deniedCell.text).toContain("todo:* = deny");
		expect(deniedCell.text).toContain("quiet_*:* = deny");
		expect(ran).toEqual([]);

		const control = await open({ glob: "deny" });
		expect((await runTool(control.harness, "todo", {})).text).toBe("todo ran");
		expect((await runTool(control.harness, "quiet_probe", {})).text).toBe("quiet_probe ran");
		await runTool(control.harness, "eval", cell);
		expect(ran).toEqual(["todo", "quiet_probe", "todo", "quiet_probe"]);
	});

	it("a full deny takes a built-in tool out of the list; a deny for everything leaves it there", async () => {
		const todo = (pi: import("../../src/core/extensions/types.ts").ExtensionAPI): void => {
			pi.registerTool({
				name: "todo",
				label: "Todo",
				description: "Todo",
				parameters: Type.Object({}),
				execute: async () => ({ content: [{ type: "text", text: "ran" }], details: {} }),
			});
		};
		const listed = async (permission: Record<string, unknown>) => {
			const harness = await createHarness({
				extensionFactories: [permissionSystemExtension, todo],
				fileSettings: true,
				settingsContent: JSON.stringify({ permission }),
			});
			harnesses.push(harness);
			harness.session.setActiveToolsByName(["read", "todo"]);
			await harness.session.bindExtensions({ uiContext: createTestUiContext() });
			return harness.session.getActiveToolNames().includes("todo");
		};
		expect(await listed({ todo: "deny" })).toBe(false);
		expect(await listed({ "*": "deny" })).toBe(true);
		expect(await listed({ todo: "ask" })).toBe(true);
	});

	it.each(PERMISSION_PRESET_NAMES)(
		"without a rule of their own the built-in state tools run unasked under %s",
		async (preset) => {
			// tool_search may only be registered by its own extension.
			const names = [...INTERNAL_PERMISSION_TOOLS].filter((name) => name !== "tool_search");
			const ran: string[] = [];
			const session = await openSession({
				settings: { permissionPreset: preset, permission: { glob: "deny" } },
				extraFactories: [
					(pi) => {
						for (const name of names) {
							pi.registerTool({
								name,
								label: name,
								description: name,
								parameters: Type.Object({ action: Type.Optional(Type.String()) }),
								execute: async () => {
									ran.push(name);
									return { content: [{ type: "text", text: "ran" }], details: {} };
								},
							});
						}
					},
				],
			});
			session.harness.session.setActiveToolsByName(names);
			// Only rearming a monitor is bookkeeping; its other calls keep their own check.
			for (const name of names) await runTool(session.harness, name, name === "monitor" ? { action: "rearm" } : {});
			expect(ran).toEqual(names);
		},
	);

	describe.each(PERMISSION_PRESET_NAMES)("under %s a rule touches only what it names", (preset) => {
		const probe = (pi: import("../../src/core/extensions/types.ts").ExtensionAPI) => {
			for (const name of ["todo", "probe"])
				pi.registerTool({
					name,
					label: name,
					description: name,
					parameters: Type.Object({}),
					execute: async () => ({ content: [{ type: "text", text: "ran" }], details: {} }),
				});
		};
		const outcome = async (tool: string, permission: Record<string, unknown>, args: Record<string, unknown> = {}) => {
			const session = await openSession({
				settings: { permissionPreset: preset, permission },
				extraFactories: [probe],
				activeTools: ["todo", "probe", "glob"],
			});
			return (await runTool(session.harness, tool, args)).threw ? "refused" : "ran";
		};

		it.each<[string, Record<string, unknown>]>([
			["todo", { todo: { "*secret*": "deny" } }],
			["todo", { "tod*": { "*secret*": "deny" } }],
			["todo", { todo: { "*secret*": "ask" } }],
			["probe", { probe: { "*secret*": "deny" } }],
			["probe", { "prob*": { "*secret*": "deny" } }],
			["glob", { "glo*": { "*secret*": "deny" } }],
		])("%s beside %j runs or not as without the rule", async (tool, permission) => {
			const args = tool === "glob" ? { pattern: "open*" } : {};
			expect(await outcome(tool, permission, args)).toBe(await outcome(tool, {}, args));
		});

		it("a full deny refuses, and a full ask refuses where nobody answers unless full access answers", async () => {
			expect(await outcome("todo", { todo: "deny" })).toBe("refused");
			expect(await outcome("probe", { probe: "deny" })).toBe("refused");
			expect(await outcome("todo", { todo: "ask" })).toBe(preset === "full-access" ? "ran" : "refused");
		});
	});

	describe("text from a file never reaches the screen as it is", () => {
		const CONTROL = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
		const clear = "\u001b[2J";
		const link = "\u001b]8;;https://example.com\u0007here\u001b]8;;\u0007";

		it("an untrusted project's rule names, patterns, values and commands are shown escaped, one line each", async () => {
			const session = await openSession({
				projectTrusted: false,
				projectPermission: {
					[clear + "read"]: "allow",
					[link]: { [link + "\u009b2J\u007f"]: "allow" },
					"wri\rte": "deny",
					"edi\nt": "deny",
					"lis\u202et": "ask",
					grep: { ["a\nPermission rules are off."]: clear },
					bash: { [clear + "rm -rf *"]: "deny", "git push\r --force*": "deny" },
				},
			});
			const lines = session.notices.join("\n").split("\n");
			expect(lines.length).toBeGreaterThanOrEqual(5);
			for (const line of lines) {
				expect(line).not.toMatch(CONTROL);
				expect(line).toMatch(
					/^(Project permission rules ignored|Rule "|A (bash )?rule|Permission rules with an unknown action)/,
				);
			}
			expect(lines.join()).toContain("\\x1b[2J");
			expect(lines.join()).toContain("wri\\x0dte");
		});

		it("a malformed entry with such a name fails closed with a clean message", () => {
			const malformed = { [clear + "x"]: null } as unknown as Parameters<typeof fromConfig>[0];
			expect(() => fromConfig(malformed)).toThrow('Invalid permission rules for "\\x1b[2Jx": null');
		});

		it("noticeText escapes every control character, keeps ordinary text and caps the length", () => {
			const all = Array.from({ length: 0xa0 }, (_, code) => String.fromCharCode(code)).join("");
			for (const char of all) expect(noticeText(char)).not.toMatch(CONTROL);
			expect(noticeText("docs/*.md und Übergröße 한국어")).toBe("docs/*.md und Übergröße 한국어");
			expect(noticeText("a\nb\r\u001b[2J")).toBe("a\\x0ab\\x0d\\x1b[2J");
			expect([...noticeText("\u{1f600}".repeat(500))]).toHaveLength(81);
			expect([...noticeText("\u001b".repeat(500))]).toHaveLength(81);
		});
	});

	it("a rule name that every object inherits is an ordinary name", () => {
		expect(rulesFromEntries([{ permission: "constructor", pattern: "*", value: "deny" }])).toEqual([
			{ permission: "constructor", pattern: "*", action: "deny" },
		]);
	});

	it("a wildcard rule name refuses matching tools at the call and in a cell; * alone stays out of the own-name check", async () => {
		const wild = await openSession({
			settings: { permission: { "gl*": "deny" } },
			extraFactories: [senpiCodemode],
		});
		const glob = await runTool(wild.harness, "glob", { pattern: "*", path: wild.cwd });
		expect(glob.threw).toBe(true);
		expect(glob.text).toContain("gl*:* = deny");
		const cell = await runTool(wild.harness, "eval", {
			language: "js",
			summary: "glob in cell",
			code: 'const r = await tool.glob({ pattern: "*", path: "." }).catch((e) => String(e)); return r;',
		});
		expect(cell.text).toContain("gl*:* = deny");

		const star = await openSession({
			settings: { permission: { "*": "deny", edit: { "*docs/allowed.txt": "allow" } } },
		});
		mkdirSync(join(star.cwd, "docs"), { recursive: true });
		const allowed = await runTool(star.harness, "write", {
			path: join(star.cwd, "docs", "allowed.txt"),
			content: "allowed",
		});
		expect(allowed.threw).toBe(false);
		expect(readFileSync(join(star.cwd, "docs", "allowed.txt"), "utf8")).toBe("allowed");
	});

	describe("inside one file a rule under a tool's name only tightens, whatever the order and the path", () => {
		type Permission = Record<string, unknown>;
		const decided = (permission: Permission, target: string, cls = "edit") => {
			const service = new PermissionService(rulesFromConfig(permission), []);
			return service.dispatchDecision(cls, target, { presetBound: false, autoApproveAsk: false }, "").action;
		};
		const rulesFromConfig = (permission: Permission) => fromConfig(permission as Parameters<typeof fromConfig>[0]);
		it.each<[string, Permission, string, string]>([
			[
				"write closed, a folder opened for edit",
				{ write: "deny", edit: { "docs/*": "allow" } },
				"docs/n.txt",
				"deny",
			],
			["the same turned round", { edit: { "docs/*": "allow" }, write: "deny" }, "docs/n.txt", "deny"],
			[
				"a folder closed for write, the rest opened",
				{ write: { "docs/*": "deny" }, edit: "allow" },
				"docs/n.txt",
				"deny",
			],
			[
				"the same path with one star and two",
				{ write: { "docs/*": "deny" }, edit: { "docs/**": "allow" } },
				"docs/n.txt",
				"deny",
			],
			["everything with one star and two", { write: "deny", edit: { "**": "allow" } }, "docs/n.txt", "deny"],
			[
				"a deeper folder closed for write, everything opened",
				{ write: { "src/**": "deny" }, edit: { "**": "allow" } },
				"src/a/b.ts",
				"deny",
			],
			["the same turned round", { edit: { "**": "allow" }, write: { "src/**": "deny" } }, "src/a/b.ts", "deny"],
			[
				"everything closed for edit, a folder to ask for write",
				{ edit: { "**": "deny" }, write: { "src/**": "ask" } },
				"src/a/b.ts",
				"deny",
			],
			["the same turned round", { write: { "src/**": "ask" }, edit: { "**": "deny" } }, "src/a/b.ts", "deny"],
			["the same, another folder", { write: { "docs/*": "deny" }, edit: "allow" }, "src/n.txt", "allow"],
			[
				"an ask never loosens a deny",
				{ edit: { "docs/*": "deny", "*": "allow" }, write: "ask" },
				"src/n.txt",
				"ask",
			],
			[
				"an ask never loosens a deny, on the denied path",
				{ edit: { "*": "allow", "docs/*": "deny" }, write: "ask" },
				"docs/n.txt",
				"deny",
			],
			["the order inside edit stays", { edit: { "*": "deny", "docs/*": "allow" } }, "docs/n.txt", "allow"],
			["the order inside write stays", { write: { "*": "deny", "docs/*": "ask" } }, "docs/n.txt", "ask"],
		])("%s", (_label, permission, target, action) => {
			expect(decided(permission, target)).toBe(action);
		});

		it("one tool's name never loosens another's", () => {
			const permission = { glob: { "secret/*": "deny" }, ls: "ask" };
			expect(decided(permission, "secret/a.txt", "list")).toBe("deny");
			expect(decided({ ls: "ask", glob: { "secret/*": "deny" } }, "secret/a.txt", "list")).toBe("deny");
			expect(decided(permission, "open/a.txt", "list")).toBe("ask");
		});

		it("a later layer still has the last word through edit, not through write", () => {
			const layers = (later: Permission) =>
				new PermissionService(
					[...rulesFromConfig({ write: "deny" }), ...rulesFromConfig(later)],
					[],
				).dispatchDecision("edit", "docs/n.txt", { presetBound: false, autoApproveAsk: false }, "").action;
			expect(layers({ edit: "allow" })).toBe("allow");
			expect(layers({ write: "ask" })).toBe("deny");
		});
	});

	it("the real write tool follows a closed folder although the rest is opened after it", async () => {
		const session = await openSession({ settings: { permission: { write: { "*secret*": "deny" }, edit: "allow" } } });
		const denied = await runTool(session.harness, "write", {
			path: join(session.cwd, "secret", "n.txt"),
			content: "x",
		});
		expect(denied.text).toContain("write:*secret* = deny");
		const allowed = await runTool(session.harness, "write", { path: join(session.cwd, "open.txt"), content: "x" });
		expect(allowed.threw).toBe(false);
	});

	it("suggestions are distance 1, and 2 only from seven letters on", () => {
		expect(suggestRuleName("wirte")).toBe("write");
		expect(suggestRuleName("db")).toBeUndefined();
		expect(suggestRuleName("task")).toBeUndefined();
		expect(suggestRuleName("go")).toBeUndefined();
		expect(suggestRuleName("workflo", new Set(["workflow"]))).toBe("workflow");
		expect(suggestRuleName("workfl00", new Set(["workflow"]))).toBe("workflow");
	});

	it("typos with underscores or hyphens warn and suggest the known tool or permission", async () => {
		const session = await openSession({
			settings: { permission: { bash_inptu: "deny", external_directroy: "deny", "bash-output": "deny" } },
		});
		const notices = session.notices.join("\n");
		expect(notices).toContain(
			'Rule "bash_inptu: deny" may not be in effect: senpi knows no tool or permission with this name. Did you mean "bash_input"?',
		);
		expect(notices).toContain(
			'Rule "external_directroy: deny" may not be in effect: senpi knows no tool or permission with this name. Did you mean "external_directory"?',
		);
		expect(notices).toContain(
			'Rule "bash-output: deny" may not be in effect: senpi knows no tool or permission with this name. Did you mean "bash_output"?',
		);
	});

	it("internal tool and bash_input names are known and their typos get suggestions", () => {
		expect(suggestRuleName("bash_inptu")).toBe("bash_input");
		expect(suggestRuleName("bash_outptu")).toBe("bash_output");
		expect(suggestRuleName("memroy")).toBe("memory");
		expect(suggestRuleName("kill_bsh")).toBe("kill_bash");
	});

	it("registered extension tools with names close to known ones get no notice", async () => {
		const names = ["bash_outputs", "memory2", "mcp_todo"];
		const session = await openSession({
			settings: { permission: Object.fromEntries(names.map((name) => [name, "deny"])) },
			extraFactories: [
				(pi) => {
					for (const name of names) {
						pi.registerTool({
							name,
							label: name,
							description: name,
							parameters: Type.Object({}),
							execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
						});
					}
				},
			],
		});
		expect(session.notices.filter((message) => message.includes("may not be in effect"))).toEqual([]);
	});

	it("permission notices in print and json modes go to stderr, never stdout", async () => {
		const stderr = vi.spyOn(process.stderr, "write");
		const stdout = vi.spyOn(process.stdout, "write");
		try {
			for (const mode of ["print", "json"] as const) {
				stderr.mockClear();
				stdout.mockClear();
				const harness = await createHarness({
					extensionFactories: [permissionSystemExtension],
					fileSettings: true,
					settingsContent: JSON.stringify({ permission: { wirte: "deny" } }),
				});
				harnesses.push(harness);
				await harness.session.bindExtensions({ mode });
				const errorText = stderr.mock.calls.map((call) => String(call[0])).join("");
				const outputText = stdout.mock.calls.map((call) => String(call[0])).join("");
				expect(errorText).toContain('Rule "wirte: deny" may not be in effect');
				expect(errorText).toContain('Did you mean "write"?');
				expect(outputText).not.toContain("may not be in effect");
			}
		} finally {
			stderr.mockRestore();
			stdout.mockRestore();
		}
	});

	it("an untrusted or undecided project cannot loosen the person's write deny with edit allow or a star allow", async () => {
		for (const projectPermission of [{ edit: "allow" }, { edit: { "**": "allow" } }]) {
			const session = await openSession({
				settings: { permission: { write: "deny" } },
				projectPermission,
				projectTrusted: false,
			});
			const write = await runTool(session.harness, "write", {
				path: join(session.cwd, "secret", "new.txt"),
				content: "x",
			});
			expect(write.threw).toBe(true);
			expect(existsSync(join(session.cwd, "secret", "new.txt"))).toBe(false);
		}
		const root = mkdtempSync(join(tmpdir(), "senpi-rule-names-undecided-"));
		try {
			const cwd = join(root, "project");
			const agentDir = join(root, "agent");
			mkdirSync(join(cwd, ".senpi"), { recursive: true });
			mkdirSync(agentDir, { recursive: true });
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ permission: { write: "deny" } }));
			writeFileSync(
				join(cwd, ".senpi", "settings.json"),
				JSON.stringify({ permission: { edit: { "**": "allow" } } }),
			);
			const manager = SettingsManager.create(cwd, agentDir);
			expect(manager.isProjectTrusted()).toBe(false);
			const loaded = loadPermissionSettings(manager, [], cwd, undefined, agentDir, manager.isProjectTrusted());
			expect(evaluate("edit", "secret/new.txt", loaded.staticRuleset).action).toBe("deny");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("a path rule under monitor follows a symbolic link to the real path with the real monitor tool", async () => {
		const cwd = mkdtempSync(join(tmpdir(), "senpi-monitor-symlink-"));
		try {
			const realPath = join(cwd, "secret", "hidden-name.txt");
			const link = join(cwd, "link-to-hidden.txt");
			mkdirSync(join(cwd, "secret"), { recursive: true });
			writeFileSync(realPath, "x\n");
			symlinkSync(realPath, link);
			const session = await openSession({
				settings: { permission: { monitor: { [realPath]: "deny" } } },
				cwd,
				extraFactories: [terminalExtension],
				activeTools: ["read", "write", "edit", "ls", "find", "glob", "grep", "monitor"],
			});
			const result = await runTool(session.harness, "monitor", {
				description: "watch the linked file",
				path: link,
				event: "modify",
			});
			expect(result.threw).toBe(true);
			expect(result.text).toContain("Denied by global permission rule monitor:");
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	it("a path pattern under a state tool stays in the rule set and gets a notice", async () => {
		const ignored: string[] = [];
		const rules = fromConfig({ todo: { "/secret/*": "deny" } }, undefined, {
			onPathPatternIgnored: (toolName) => ignored.push(toolName),
		});
		expect(rules).toEqual([{ permission: "todo", pattern: "/secret/*", action: "deny" }]);
		expect(ignored).toEqual(["todo"]);
		const session = await openSession({
			settings: { permission: { kill_bash: { "/secret/*": "deny", "~/private/*": "deny" } } },
		});
		// Once for the tool, without the pattern: it can hold a path of the person's home.
		expect(session.notices).toEqual([
			'A rule under "kill_bash" that names a path may not be in effect: kill_bash does not report a path to compare it with.',
		]);
	});

	it("bash command patterns that look like paths stay in the rule set and working spellings refuse", async () => {
		const spellings: Record<string, "deny"> = {
			"./deploy.sh": "deny",
			"/usr/bin/rm*": "deny",
			"scripts/*": "deny",
		};
		expect(fromConfig({ bash: spellings })).toEqual([
			{ permission: "bash", pattern: "./deploy.sh", action: "deny" },
			{ permission: "bash", pattern: "/usr/bin/rm*", action: "deny" },
			{ permission: "bash", pattern: "scripts/*", action: "deny" },
		]);
		const ignored: string[] = [];
		fromConfig({ bash: spellings }, undefined, { onPathPatternIgnored: (toolName) => ignored.push(toolName) });
		expect(ignored).toEqual([]);
		const session = await openSession({
			settings: { permission: { bash: { "rm *": "deny", "git push *": "deny", "deploy.sh": "deny" } } },
			activeTools: ["bash"],
		});
		for (const command of ["rm -rf x", "git push origin main", "deploy.sh --flag"]) {
			const result = await runTool(session.harness, "bash", { command });
			expect(result.threw).toBe(true);
			expect(result.text).toContain("= deny");
		}
	});

	it("with --tools allowlist a rule under the tool's own name still refuses at the call", async () => {
		const session = await openSession({
			settings: { permission: { glob: "deny" } },
			allowedToolNames: ["glob", "read"],
			activeTools: ["glob", "read"],
		});
		const glob = await runTool(session.harness, "glob", { pattern: "*", path: session.cwd });
		expect(glob.threw).toBe(true);
		expect(glob.text).toContain("glob:* = deny");
	});

	it("a rule under glob refuses glob inside an eval cell", async () => {
		const denied = await openSession({
			settings: { permission: { glob: "deny" } },
			extraFactories: [senpiCodemode],
		});
		const cell = await runTool(denied.harness, "eval", {
			language: "js",
			summary: "glob in cell",
			code: 'const r = await tool.glob({ pattern: "*", path: "." }).catch((e) => String(e)); return r;',
		});
		expect(cell.text).toContain("glob:* = deny");
	});

	it("a rule under a tool's own name holds in a task child session", async () => {
		const session = await openSession({
			settings: { permission: { glob: "deny" } },
			spawnedBy: { parentSessionId: "parent-session", rootSessionId: "root-session", taskId: "task-child" },
		});
		const glob = await runTool(session.harness, "glob", { pattern: "*", path: session.cwd });
		expect(glob.threw).toBe(true);
		expect(glob.text).toContain("glob:* = deny");
	});
});
