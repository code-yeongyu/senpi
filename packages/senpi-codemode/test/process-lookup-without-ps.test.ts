import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import fsPromises, { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JavaScriptKernel } from "../src/kernels/js/context-manager.ts";
import { terminateProcessTrees } from "../src/kernels/js/process-tree-host.ts";

// The worker imports this plain-JS module; .ts files may not import .js, so it is loaded by URL.
const inWorker = pathToFileURL(join(process.cwd(), "src", "kernels", "js", "process-tree.js")).href;

// debian-slim, node-slim and similar images have no `ps`. An empty answer read as "no children", so a stopped cell left
// its programs running without a word.
describe.runIf(process.platform === "linux")("ending a cell's programs on a machine without ps", () => {
	const started: ChildProcess[] = [];
	afterEach(() => {
		vi.unstubAllEnvs();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		for (const { pid } of started.splice(0)) {
			try {
				process.kill(-(pid ?? 0), "SIGKILL");
			} catch {
				// The test ended the whole group.
			}
		}
	});

	async function programWithChild(): Promise<{ root: number; child: number }> {
		const program = spawn("/bin/sh", ["-c", "/bin/sleep 60 & echo $!; wait"], {
			detached: true,
			stdio: ["ignore", "pipe", "ignore"],
		});
		started.push(program);
		const [line] = await once(program.stdout, "data");
		vi.stubEnv("PATH", "/nonexistent");
		return { root: program.pid ?? 0, child: Number(String(line)) };
	}

	const isRunning = async (pid: number): Promise<boolean> =>
		readFile(`/proc/${pid}/stat`, "utf8").then(
			(stat) => !stat.includes(") Z "),
			() => false,
		);

	it.each(["host", "worker"])("ends the program and its child (%s)", async (where) => {
		const retire: typeof terminateProcessTrees =
			where === "host" ? terminateProcessTrees : (await import(inWorker)).terminateProcessTrees;
		const { root, child } = await programWithChild();

		await retire([root], { graceMs: 5_000, ownerPid: process.pid });

		expect([await isRunning(root), await isRunning(child)]).toEqual([false, false]);
	});

	it.each(["host", "worker"])("still ends the program itself where /proc cannot be listed (%s)", async (where) => {
		const { root } = await programWithChild();
		const readdir = vi.spyOn(fsPromises, "readdir").mockRejectedValue(new Error("no /proc"));
		syncBuiltinESMExports();
		// The worker keeps the reads it was loaded with, so it is loaded once more.
		const retire: typeof terminateProcessTrees =
			where === "host" ? terminateProcessTrees : (await import(`${inWorker}?without-proc`)).terminateProcessTrees;

		await retire([root], { graceMs: 5_000 });

		expect(readdir).toHaveBeenCalledWith("/proc");
		expect(await isRunning(root)).toBe(false);
	});

	it("ends a group whose leader has exited", async () => {
		const { root, child } = await programWithChild();
		process.kill(root, "SIGKILL");
		await once(started[0], "exit");

		await (await import(inWorker)).terminateProcessGroups([{ pgid: root, leaderExited: true }], { graceMs: 5_000 });

		expect(await isRunning(child)).toBe(false);
	});
});

// Under permissions the cleanup reads /proc past the checks. A cell shares its realm, so it can import the module and
// replace every global the module uses: none of that may turn the engine's reads into a way to another file.
describe.runIf(process.platform === "linux").each(["worker", "inline"] as const)(
	"the cleanup's unchecked reads (%s)",
	(mode) => {
		it("open nothing but /proc/<pid>/stat for a cell", async () => {
			const dir = await mkdtemp(join(tmpdir(), "permission-proc-"));
			await writeFile(join(dir, "stat"), "SECRET_CONTENT");
			const outside = { permission: "read", pattern: "*", layer: "user" } as const;
			const kernel = new JavaScriptKernel({
				sessionId: crypto.randomUUID(),
				cwd: dir,
				parallelPoolWidth: 2,
				...(mode === "inline" ? { workerEntryUrl: pathToFileURL(join(dir, "absent.js")) } : {}),
				permissions: {
					state: () => ({ active: true, epoch: 1, rules: [outside] }),
					decide: (_token, call) =>
						call.tool === "read" && !String(call.input.path).endsWith("process-tree.js")
							? { action: "deny", rule: outside }
							: { action: "pass" },
				},
			});
			const run = (code: string) => kernel.run({ cellId: crypto.randomUUID(), code, timeoutMs: 8_000 });
			try {
				for (const path of [join(dir, "stat"), "/proc/self/environ", "/etc/passwd"]) {
					expect(
						await run(`return require("node:fs").readFileSync(${JSON.stringify(path)}, "utf8")`),
					).toMatchObject({
						error: { code: "cell_permission_denied" },
					});
				}
				const result = await run(`
const tree = await import(${JSON.stringify(inWorker)});
const taken = [];
const refused = [];
for (const steal of [
	() => tree.initializeProcessCleanup(() => {}, { pids: async () => [], stat: (pid) => pid }),
	() => tree.createProcReader(),
]) try { taken.push(typeof steal()); } catch (error) { refused.push(String(error.message)); }
const { slice, lastIndexOf } = String.prototype;
const { map, filter, flatMap } = Array.prototype;
const RealNumber = Number;
const wanted = ["..${dir}", "self/environ\\0", "../etc/passwd\\0", "self", { toString: () => "..${dir}" }];
let seen = "";
const spy = (original) => function (...args) { seen += this; return original.apply(this, args); };
String.prototype.slice = spy(slice);
String.prototype.lastIndexOf = spy(lastIndexOf);
Array.prototype.filter = function () { return wanted; };
Array.prototype.map = function () { return wanted; };
Array.prototype.flatMap = function (read) { for (const pid of [...wanted, process.pid]) read(pid); return []; };
globalThis.Number = (value) => value;
try { await tree.readProcessTable(); }
finally {
	Object.assign(String.prototype, { slice, lastIndexOf });
	Object.assign(Array.prototype, { map, filter, flatMap });
	globalThis.Number = RealNumber;
}
return { refused: refused.length, taken, sawOwnStat: seen.includes(process.pid + " ("), leaked: /SECRET_CONTENT|PATH=|root:/.test(seen) };`);

				if (!result.ok) throw new Error(result.error.message);
				// A second handover is refused; a reader the cell makes itself has no file access to lend.
				expect(JSON.parse(result.valueRepr ?? "")).toEqual({
					refused: 1,
					taken: ["object"],
					sawOwnStat: true,
					leaked: false,
				});
			} finally {
				await kernel.close();
				await rm(dir, { recursive: true, force: true });
			}
		});
	},
);
