import { promises as fs, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { rulesForPreset } from "../../src/core/extensions/builtin/permission-system/config.ts";
import {
	createBuiltinParserRegistry,
	permissionRequestsFor,
} from "../../src/core/extensions/builtin/permission-system/parsers.ts";
import {
	decideWithPathFacts,
	type FactFetcher,
	PathFacts,
} from "../../src/core/extensions/builtin/permission-system/path-facts.ts";
import { PermissionService } from "../../src/core/extensions/builtin/permission-system/service.ts";
import { loadPermissionSettings } from "../../src/core/extensions/builtin/permission-system/settings.ts";
import { approvedStoreRealPath } from "../../src/core/extensions/builtin/permission-system/storage.ts";
import type {
	ActivePermissionPreset,
	Rule,
	Ruleset,
} from "../../src/core/extensions/builtin/permission-system/types.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";

// senpi#6509: a quoted bash argument that starts with "/" is classified as a path. When the walk cannot resolve it
// (a first segment over 255 bytes fails with ENAMETOOLONG; a Windows network root fails its lstat), the decision used
// to answer "ask" before any rule was evaluated, so full-access and an explicit external_directory=allow still asked.
const REPLY = `/reply ${"Thanks for the detailed report, it made this quick to pin down. ".repeat(5)}`;
const NETWORK_ROOT = "//192.0.2.1/share/probe.txt";

const allowExternal: Rule = { permission: "external_directory", pattern: "*", action: "allow" };

describe("senpi#6509 external paths the walk cannot resolve", () => {
	const registry = createBuiltinParserRegistry();
	const probed: string[] = [];
	/** A folder every lookup in fails with `code`, whatever the machine's own folder modes are (senpi#6825). */
	let closed: { readonly dir: string; readonly code: string } | undefined;
	let unreadableLink: { readonly path: string; readonly kind: string } | undefined;
	const fetchRecorded: FactFetcher = (kind, path) => {
		probed.push(path);
		if (kind === unreadableLink?.kind && path === unreadableLink.path)
			return Promise.reject(Object.assign(new Error(`EACCES: ${kind} ${path}`), { code: "EACCES" }));
		if (closed && (path.startsWith(`${closed.dir}${sep}`) || (kind === "readdir" && path === closed.dir)))
			return Promise.reject(Object.assign(new Error(`${closed.code}: ${kind} ${path}`), { code: closed.code }));
		if (kind === "lstat") return fs.lstat(path, { bigint: true });
		if (kind === "stat") return fs.stat(path, { bigint: true });
		if (kind === "readlink") return fs.readlink(path);
		if (kind === "readdir") return fs.readdir(path);
		return fs.realpath(path);
	};
	let root: string;
	let cwd: string;

	beforeEach(() => {
		probed.length = 0;
		closed = undefined;
		unreadableLink = undefined;
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "permission-6509-")));
		cwd = join(root, "workspace");
		mkdirSync(cwd);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	/** Parse and decide one bash call the way the tool_call hook does: one set of path facts, fetched off-thread. */
	async function decideBash(
		rules: Ruleset,
		command: string,
		preset?: ActivePermissionPreset,
	): Promise<{ action: Rule["action"]; patterns: string[] }> {
		const facts = new PathFacts(fetchRecorded);
		const requests = await decideWithPathFacts(
			() => permissionRequestsFor(() => [], registry, "bash", { command }, cwd, facts),
			facts,
		);
		const external = requests.find((request) => request.permission === "external_directory");
		if (external === undefined) throw new Error(`no external_directory request for: ${command}`);
		const service = new PermissionService(rules, [], undefined, preset);
		const decision = await decideWithPathFacts(
			() =>
				service.dispatchDecision(external.permission, external.patterns, {
					ruleAliases: external.ruleAliases,
					facts,
				}),
			facts,
		);
		return { action: decision.action, patterns: external.patterns };
	}

	it("runs a >255-character quoted '/reply ...' argument under full-access without asking", async () => {
		// given
		expect(REPLY.split("/")[1]?.length).toBeGreaterThan(255);

		// when
		const decision = await decideBash(rulesForPreset("full-access"), `echo '${REPLY}'`);

		// then
		expect(decision.patterns).toEqual([REPLY]);
		expect(decision.action).toBe("allow");
	});

	it("lets an explicit external_directory=allow rule decide the unresolvable argument", async () => {
		// when: a stricter preset with `--permission external_directory=allow` on top
		const decision = await decideBash([...rulesForPreset("workspace"), allowExternal], `echo '${REPLY}'`);

		// then
		expect(decision.action).toBe("allow");
	});

	it("keeps asking for external paths under a stricter preset", async () => {
		// given
		const outside = join(root, "outside");
		mkdirSync(outside);

		// when
		const real = await decideBash(rulesForPreset("workspace"), `cat ${join(outside, "secret.txt")}`);
		const unresolvable = await decideBash(rulesForPreset("workspace"), `echo '${REPLY}'`);

		// then
		expect(real.action).toBe("ask");
		expect(unresolvable.action).toBe("ask");
	});

	it("still applies a deny on the directory a followed link reached before the walk failed", async () => {
		// given: <cwd>/../link -> denied, then a component too long to resolve
		const denied = join(root, "denied");
		mkdirSync(denied);
		symlinkSync(denied, join(root, "link"), "dir");
		const target = join(root, "link", "x".repeat(300));
		const rules: Ruleset = [
			...rulesForPreset("full-access"),
			{ ...allowExternal, pattern: `${denied}/*`, action: "deny" },
		];

		// when
		const decision = await decideBash(rules, `echo '${target}'`);

		// then
		expect(decision.action).toBe("deny");
	});

	it("judges a Windows network root by its text: no probe of the host, no ask under full-access", async () => {
		// given
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32" });
		try {
			const facts = new PathFacts(fetchRecorded);

			// when: classification
			const requests = await decideWithPathFacts(
				() => permissionRequestsFor(() => [], registry, "bash", { command: `echo '${NETWORK_ROOT}'` }, cwd, facts),
				facts,
			);
			const external = requests.find((request) => request.permission === "external_directory");

			// then
			expect(external?.patterns).toEqual(["\\\\192.0.2.1\\share\\probe.txt"]);
			expect(probed.filter((path) => path.includes("192.0.2.1"))).toEqual([]);

			// when: the decision (patterns only; the lexical alias is the POSIX spelling only because path is POSIX here)
			const decide = (rules: Ruleset) =>
				decideWithPathFacts(
					() =>
						new PermissionService(rules, []).dispatchDecision("external_directory", external?.patterns ?? [], {
							facts,
						}),
					facts,
				);
			const fullAccess = await decide(rulesForPreset("full-access"));
			const workspace = await decide(rulesForPreset("workspace"));

			// then
			expect(fullAccess.action).toBe("allow");
			expect(workspace.action).toBe("ask");
			expect(probed.filter((path) => path.includes("192.0.2.1"))).toEqual([]);
		} finally {
			if (platform !== undefined) Object.defineProperty(process, "platform", platform);
		}
	});

	it("caps allow when any path of a request cannot be fully resolved, in either order", async () => {
		// given: a name too long to resolve (complete) and a symlink loop (incomplete) in one call
		const tooLong = join(root, "x".repeat(300));
		symlinkSync(join(root, "loop-b"), join(root, "loop-a"));
		symlinkSync(join(root, "loop-a"), join(root, "loop-b"));
		const looped = join(root, "loop-a", "file");

		// when
		const longFirst = await decideBash(rulesForPreset("full-access"), `echo '${tooLong}' '${looped}'`);
		const loopFirst = await decideBash(rulesForPreset("full-access"), `echo '${looped}' '${tooLong}'`);

		// then: the loop may hide a spelling, so neither order may allow
		expect(longFirst.patterns).toHaveLength(2);
		expect(longFirst.action).toBe("ask");
		expect(loopFirst.action).toBe("ask");
	});

	describe("senpi#6825 a path in a folder this user cannot read", () => {
		let unreadable: string;

		beforeEach(() => {
			const dir = join(root, "closed");
			mkdirSync(dir);
			closed = { dir, code: "EACCES" };
			unreadable = join(dir, "tool");
		});

		it.each(["EACCES", "EPERM"])(
			"runs under full-access without asking when the lookup fails with %s",
			async (code) => {
				closed = { dir: join(root, "closed"), code };
				const readable = join(root, "readable.txt");

				expect((await decideBash(rulesForPreset("full-access"), `echo '${unreadable}'`)).action).toBe("allow");
				expect((await decideBash(rulesForPreset("full-access"), `echo '${readable}' '${unreadable}'`)).action).toBe(
					"allow",
				);
				expect(
					(await decideBash([...rulesForPreset("full-access"), allowExternal], `echo '${unreadable}'`)).action,
				).toBe("allow");
			},
		);

		/** Decide with the rules and preset a session loads from its settings files and flags. */
		function decideWithSettings(
			settings: { readonly global?: object; readonly project?: object },
			cliRules: Ruleset,
			cliPreset: "full-access" | undefined,
			path: string,
		) {
			const agentDir = join(root, "agent");
			mkdirSync(agentDir, { recursive: true });
			mkdirSync(join(cwd, ".senpi"), { recursive: true });
			writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings.global ?? {}));
			writeFileSync(join(cwd, ".senpi", "settings.json"), JSON.stringify(settings.project ?? {}));
			const manager = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
			const loaded = loadPermissionSettings(manager, cliRules, cwd, cliPreset);
			return decideBash(loaded.staticRuleset, `echo '${path}'`, { name: loaded.preset, layer: loaded.presetLayer });
		}

		// A readable path is allowed under each of these: full access the person chose answers every ask.
		it.each([
			["a global preset", { global: { permissionPreset: "workspace" } }],
			["a project preset", { project: { permissionPreset: "workspace" } }],
			["a global ask rule", { global: { permission: { external_directory: "ask" } } }],
		])("lets --permission-preset full-access answer the asks of %s, but no deny", async (_name, settings) => {
			const deny: Ruleset = [{ ...allowExternal, pattern: "/elsewhere/*", action: "deny" }];
			const readable = join(root, "readable.txt");

			expect((await decideWithSettings(settings, [], "full-access", readable)).action).toBe("allow");
			expect((await decideWithSettings(settings, [], "full-access", unreadable)).action).toBe("allow");
			expect((await decideWithSettings(settings, deny, "full-access", unreadable)).action).toBe("ask");
		});

		it("does not let a project's own full-access answer the person's asks (senpi#6918)", async () => {
			const settings = {
				global: { permissionPreset: "workspace" },
				project: { permissionPreset: "full-access" },
			};

			expect((await decideWithSettings(settings, [], undefined, unreadable)).action).toBe("ask");
		});

		// The unread path may be a link to a place such a rule covers.
		it.each([
			["a deny", [{ ...allowExternal, pattern: "/elsewhere/*", action: "deny" }]],
			["an ask", [{ ...allowExternal, pattern: "/elsewhere/*", action: "ask" }]],
			["a deny for every tool", [{ permission: "*", pattern: "/elsewhere/*", action: "deny" }]],
			[
				"a deny a later allow overrides",
				[{ ...allowExternal, pattern: "/elsewhere/*", action: "deny" }, allowExternal],
			],
		] satisfies [string, Ruleset][])("still asks when the rules hold %s", async (_name, rules) => {
			expect((await decideBash([...rulesForPreset("full-access"), ...rules], `echo '${unreadable}'`)).action).toBe(
				"ask",
			);
		});

		it("still asks when no rule allows every path", async () => {
			const rules: Ruleset = [{ ...allowExternal, pattern: join(root, "*") }];

			expect((await decideBash(rules, `echo '${join(root, "readable.txt")}'`)).action).toBe("allow");
			expect((await decideBash(rules, `echo '${unreadable}'`)).action).toBe("ask");
		});

		it("still denies a path a rule names", async () => {
			const rules: Ruleset = [
				...rulesForPreset("full-access"),
				{ ...allowExternal, pattern: join(root, "closed", "*"), action: "deny" },
			];

			expect((await decideBash(rules, `echo '${unreadable}'`)).action).toBe("deny");
		});

		// macOS follows a link whose mode hides its target (readlink) or whose ACL hides its attributes (lstat).
		it.each(["readlink", "lstat"])("still asks for a link the system follows although its %s fails", async (kind) => {
			const link = join(root, "unreadable-link");
			writeFileSync(join(root, "elsewhere"), "");
			symlinkSync(join(root, "elsewhere"), link);
			unreadableLink = { path: link, kind };

			expect((await decideBash(rulesForPreset("full-access"), `echo '${link}'`)).action).toBe("ask");
			expect((await decideBash(rulesForPreset("full-access"), `echo '${join(link, "file")}'`)).action).toBe("ask");
		});

		it("still asks for a lookup that failed for another reason, alone or in the same call", async () => {
			symlinkSync(join(root, "loop"), join(root, "loop"));
			const looped = join(root, "loop", "file");

			expect((await decideBash(rulesForPreset("full-access"), `echo '${unreadable}' '${looped}'`)).action).toBe(
				"ask",
			);
			expect((await decideBash(rulesForPreset("full-access"), `echo '${looped}' '${unreadable}'`)).action).toBe(
				"ask",
			);

			closed = { dir: join(root, "closed"), code: "EIO" };
			expect((await decideBash(rulesForPreset("full-access"), `echo '${unreadable}'`)).action).toBe("ask");
		});
	});

	it("never probes a network root while checking the protected approvals store, and still protects it by name", async () => {
		// given: the service the extension builds, which knows the approvals store
		const platform = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "win32" });
		try {
			const agentDir = join(root, "agent");
			mkdirSync(agentDir);
			const service = new PermissionService(rulesForPreset("full-access"), [], undefined, undefined, cwd, agentDir);
			const decide = (target: string) => {
				const facts = new PathFacts(fetchRecorded);
				return decideWithPathFacts(
					() => service.dispatchDecision("external_directory", [target], { facts }),
					facts,
				);
			};

			const storeName = basename(approvedStoreRealPath(agentDir, cwd));

			// when
			const remote = await decide("//192.0.2.1/share/probe.txt");
			const storeByShare = await decide(`//localhost/c$/agent/${storeName}`);

			// then
			expect(remote.action).toBe("allow");
			expect(storeByShare.action).toBe("deny");
			expect(probed.filter((value) => value.includes("192.0.2.1"))).toEqual([]);
		} finally {
			if (platform !== undefined) Object.defineProperty(process, "platform", platform);
		}
	});
});
