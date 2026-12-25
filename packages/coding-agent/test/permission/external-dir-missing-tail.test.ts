import { promises as fs, mkdirSync, mkdtempSync, realpath, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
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
import { approvedStoreRealPath } from "../../src/core/extensions/builtin/permission-system/storage.ts";

/** Name by name, so a text of any length can resolve: the `realpath` of glibc does that, the one of macOS does not. */
const realpathByName = promisify(realpath);

// A quoted bash argument that starts with "/" is classified as a path. More text than the longest path a system call
// takes must not cost more lookups: each one holds the whole text up to its name, which made the memory of one command
// grow with the square of its length. The texts here are longer than that on macOS and Linux.
describe.skipIf(process.platform === "win32")("a long quoted argument that is read as a path", () => {
	const longText = (names: number): string => `/senpi-no-such-folder${"/name".repeat(names)}`;
	let root: string;
	let cwd: string;
	const probed: string[] = [];
	/** A path that answers like the working directory, in a folder that does not exist. */
	const unlisted = "/senpi-no-such-folder/unlisted";
	const fetchRecorded: FactFetcher = (kind, path) => {
		probed.push(path);
		if (kind === "stat" && path === unlisted) return fs.stat(cwd, { bigint: true });
		if (kind === "lstat") return fs.lstat(path, { bigint: true });
		if (kind === "stat") return fs.stat(path, { bigint: true });
		if (kind === "readlink") return fs.readlink(path);
		if (kind === "readdir") return fs.readdir(path);
		return realpathByName(path);
	};
	/** Parse and decide one call like the tool_call hook, with an approvals store to protect. */
	const decide = async (
		tool: string,
		input: Record<string, unknown>,
	): Promise<{ external: string[]; actions: string[] }> => {
		const facts = new PathFacts(fetchRecorded);
		const registry = createBuiltinParserRegistry();
		const requests = await decideWithPathFacts(
			() => permissionRequestsFor(() => [], registry, tool, input, cwd, facts),
			facts,
		);
		const rules = rulesForPreset("full-access");
		const service = new PermissionService(rules, [], undefined, undefined, cwd, join(root, "agent"));
		const actions = await decideWithPathFacts(
			() =>
				requests.map(
					({ permission, patterns, ruleAliases, originalPaths }) =>
						service.dispatchDecision(permission, patterns, { ruleAliases, originalPaths, facts }).action,
				),
			facts,
		);
		service.dispose();
		const external = requests.find(({ permission }) => permission === "external_directory");
		return { external: external?.patterns ?? [], actions };
	};
	const decideBash = (command: string) => decide("bash", { command });

	beforeEach(() => {
		probed.length = 0;
		root = realpathSync.native(mkdtempSync(join(tmpdir(), "permission-missing-tail-")));
		cwd = join(root, "Project");
		mkdirSync(cwd);
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	it("asks the file system for as many paths with 4000 names as with 1000", async () => {
		const short = await decideBash(`echo '${longText(1000)}'`);
		const lookups = probed.length;
		probed.length = 0;
		const long = await decideBash(`echo '${longText(4000)}'`);

		expect(short).toEqual({ external: [longText(1000)], actions: ["allow", "allow"] });
		expect(long).toEqual({ external: [longText(4000)], actions: ["allow", "allow"] });
		expect(probed.length).toBe(lookups);
	});

	it("protects the approvals store behind links in a text no system call takes", async () => {
		const link = "L".repeat(255);
		symlinkSync(".", join(root, link));
		const store = approvedStoreRealPath(join(root, "agent"), cwd);

		const { actions } = await decide("write", {
			path: store.replace(root, root + `/${link}`.repeat(17)),
			content: "",
		});

		expect(actions[0]).toBe("deny");
	});

	it("finds the working directory above a missing tail, below a folder that does not exist", async () => {
		const { external } = await decideBash(`cat '${unlisted}/new/file.txt'`);

		expect(external).toEqual([]);
	});

	it.runIf(process.platform === "darwin")("finds it above a missing tail in another letter case", async () => {
		const { external } = await decideBash(`cat '${join(root, "PROJECT", "new", "deeper", "file.txt")}'`);

		expect(external).toEqual([]);
	});
});
