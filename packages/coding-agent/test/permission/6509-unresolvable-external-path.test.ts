import { promises as fs, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import type { Rule, Ruleset } from "../../src/core/extensions/builtin/permission-system/types.ts";

// senpi#6509: a quoted bash argument that starts with "/" is classified as a path. When the walk cannot resolve it
// (a first segment over 255 bytes fails with ENAMETOOLONG; a Windows network root fails its lstat), the decision used
// to answer "ask" before any rule was evaluated, so full-access and an explicit external_directory=allow still asked.
const REPLY = `/reply ${"Thanks for the detailed report, it made this quick to pin down. ".repeat(5)}`;
const NETWORK_ROOT = "//192.0.2.1/share/probe.txt";

const allowExternal: Rule = { permission: "external_directory", pattern: "*", action: "allow" };

describe("senpi#6509 external paths the walk cannot resolve", () => {
	const registry = createBuiltinParserRegistry();
	const probed: string[] = [];
	const fetchRecorded: FactFetcher = (kind, path) => {
		probed.push(path);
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
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "permission-6509-")));
		cwd = join(root, "workspace");
		mkdirSync(cwd);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	/** Parse and decide one bash call the way the tool_call hook does: one set of path facts, fetched off-thread. */
	async function decideBash(rules: Ruleset, command: string): Promise<{ action: Rule["action"]; patterns: string[] }> {
		const facts = new PathFacts(fetchRecorded);
		const requests = await decideWithPathFacts(
			() => permissionRequestsFor(() => [], registry, "bash", { command }, cwd, facts),
			facts,
		);
		const external = requests.find((request) => request.permission === "external_directory");
		if (external === undefined) throw new Error(`no external_directory request for: ${command}`);
		const service = new PermissionService(rules, []);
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
});
