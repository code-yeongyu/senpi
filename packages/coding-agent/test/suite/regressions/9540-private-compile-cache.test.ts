import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostSpawnEnv } from "../../helpers/rpc-host-spawn-env.ts";
import { assertWorkspaceBuildPrerequisite } from "../../support/workspace-build-prerequisite.ts";

// senpi#9540: the engine put its own compile cache directory into NODE_COMPILE_CACHE, so every Node process of the user
// wrote its compiled code there. Only a value the user set may reach what the engine starts.
assertWorkspaceBuildPrerequisite(import.meta.url);

const CLI = fileURLToPath(new URL("../../../src/cli.ts", import.meta.url));
const COMPILE_CACHE = new URL("../../../src/compile-cache.ts", import.meta.url).href;
const PRINT = 'node -p "process.env.NODE_COMPILE_CACHE ?? String(undefined)"';

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "s9540-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

function environment(compileCache?: string): NodeJS.ProcessEnv {
	return {
		...hostSpawnEnv(),
		SENPI_RUNTIME: "node",
		PI_OFFLINE: "1",
		NODE_DISABLE_COMPILE_CACHE: undefined,
		NODE_COMPILE_CACHE: compileCache,
		// The default directory lies in the temp directory; it goes away with the test's own.
		TMPDIR: root,
		TEMP: root,
		TMP: root,
		SENPI_CODING_AGENT_DIR: join(root, "agent"),
	};
}

/** What a shell command of the user and a child an extension starts see in a real launch over RPC. */
async function seenBy(
	nodeArgs: readonly string[],
	compileCache?: string,
): Promise<{ shell: string; extension: string }> {
	const report = join(root, "extension.txt");
	const extension = join(root, "extension.ts");
	await writeFile(
		extension,
		`import { writeFileSync } from "node:fs";
export default (pi) => pi.on("session_start", async () => {
	const child = await pi.exec(process.execPath, ["-p", "process.env.NODE_COMPILE_CACHE ?? String(undefined)"]);
	writeFileSync(${JSON.stringify(report)}, child.stdout.trim());
});
`,
	);
	const engine = spawn(process.execPath, [...nodeArgs, CLI, "--mode", "rpc", "--no-session", "-e", extension], {
		cwd: root,
		env: environment(compileCache),
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	engine.stderr.on("data", (chunk) => {
		stderr += chunk;
	});
	const closed = new Promise<void>((resolve) => engine.once("close", () => resolve()));
	try {
		const answer = (async () => {
			for await (const line of createInterface({ input: engine.stdout })) {
				if (!line.startsWith("{")) continue;
				const message = JSON.parse(line) as { id?: string; type?: string; data?: { output?: string } };
				if (message.type === "response" && message.id === "seen") return message.data?.output?.trim() ?? "";
			}
			throw new Error(`the engine ended without an answer: ${stderr}`);
		})();
		engine.stdin.write(`${JSON.stringify({ id: "seen", type: "bash", command: PRINT })}\n`);
		const shell = await answer;
		return { shell, extension: await readFile(report, "utf8") };
	} finally {
		engine.stdin.end();
		await closed;
	}
}

describe("the engine's compile cache stays private (senpi#9540)", () => {
	it.each([
		{ launch: "in one process", nodeArgs: [] },
		{ launch: "in a process of its own", nodeArgs: ["--max-old-space-size=4096"] },
	])(
		"gives no child a directory the user did not set, with the agent $launch",
		async ({ nodeArgs }) => {
			expect(await seenBy(nodeArgs)).toEqual({ shell: "undefined", extension: "undefined" });
		},
		60_000,
	);

	it("passes on the directory the user set", async () => {
		const own = join(root, "own-cache");
		expect(await seenBy([], own)).toEqual({ shell: own, extension: own });
	});

	it.each([{ user: false }, { user: true }])(
		"keeps a session worker on the cache, set by the user: $user",
		async ({ user }) => {
			const own = join(root, "own-cache");
			const worker = join(root, "worker.mjs");
			const main = join(root, "main.mjs");
			await writeFile(
				worker,
				`import { getCompileCacheDir } from "node:module";
import { execFileSync } from "node:child_process";
import { parentPort } from "node:worker_threads";
const cache = getCompileCacheDir();
(await import(${JSON.stringify(COMPILE_CACHE)})).dropWorkerCompileCacheEnv();
const child = execFileSync(process.execPath, ["-p", "process.env.NODE_COMPILE_CACHE ?? String(undefined)"], { encoding: "utf8" }).trim();
parentPort.postMessage({ cache, child, names: ["NODE_COMPILE_CACHE", "SENPI_WORKER_COMPILE_CACHE"].filter((name) => name in process.env) });
`,
			);
			await writeFile(
				main,
				`import { getCompileCacheDir } from "node:module";
import { Worker } from "node:worker_threads";
const { enableStartupCompileCache, workerCompileCacheOptions } = await import(${JSON.stringify(COMPILE_CACHE)});
await enableStartupCompileCache();
new Worker(new URL(${JSON.stringify(pathToFileURL(worker).href)}), workerCompileCacheOptions()).once("message", (seen) =>
	console.log(JSON.stringify({ ...seen, shared: seen.cache === getCompileCacheDir() })));
`,
			);
			const engine = spawn(process.execPath, [main], {
				env: environment(user ? own : undefined),
				stdio: ["ignore", "pipe", "inherit"],
			});
			let output = "";
			for await (const chunk of engine.stdout) output += chunk;

			const seen = JSON.parse(output) as { child: string; names: string[]; shared: boolean };
			expect({ child: seen.child, names: seen.names, shared: seen.shared }).toEqual({
				child: user ? own : "undefined",
				names: user ? ["NODE_COMPILE_CACHE"] : [],
				shared: true,
			});
		},
		30_000,
	);
});
