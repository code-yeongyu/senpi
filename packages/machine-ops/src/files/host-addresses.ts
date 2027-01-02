import { type ChildProcess, spawn } from "node:child_process";
import { RUNTIME_CHILD_ENV, runtimeChildFolder } from "./runtime-child.ts";

/** What a name lookup said; a host without an entry did not answer in time. */
export type HostAnswer = { readonly addresses: readonly string[] } | { readonly code: string };

export interface HostLookupOptions {
	readonly deadlineMs: number;
	/** The program that looks the names up; tests stand in one that never answers. */
	readonly program?: string;
	readonly onSpawn?: (child: ChildProcess) => void;
}

const HOST_PROGRAM = `
const { lookup } = require("node:dns");
for (const host of process.argv.slice(1))
	lookup(host, { all: true }, (error, found) => {
		const answer = error ? { code: String(error.code || "EIO") } : { addresses: found.map((entry) => entry.address) };
		process.stdout.write(JSON.stringify([host, answer]) + "\\n");
	});
`;

/**
 * Looks `hosts` up as the system does, its hosts file included, all at the same time and within one deadline. It runs in
 * a child process: such a lookup occupies a thread of the pool that serves the files, for seconds when a name is unknown
 * (senpi#9445). The child ends with its last answer and is killed at the deadline.
 */
export function lookUpHosts(
	hosts: readonly string[],
	options: HostLookupOptions,
): Promise<ReadonlyMap<string, HostAnswer>> {
	const answers = new Map<string, HostAnswer>();
	if (hosts.length === 0) return Promise.resolve(answers);
	return new Promise((resolve, reject) => {
		const { SystemRoot } = process.env;
		// The names come from paths; after `--` one that starts with `-` is a name too, never an option of the runtime.
		const child = spawn(process.execPath, ["-e", options.program ?? HOST_PROGRAM, "--", ...hosts], {
			cwd: runtimeChildFolder(),
			stdio: ["ignore", "pipe", "ignore"],
			// One thread per name, or the fifth would wait for the first.
			env: {
				...RUNTIME_CHILD_ENV,
				UV_THREADPOOL_SIZE: String(Math.min(Math.max(hosts.length, 4), 128)),
				...(SystemRoot === undefined ? {} : { SystemRoot }),
			},
			windowsHide: true,
		});
		options.onSpawn?.(child);
		const kill = (): void => void child.kill("SIGKILL");
		process.once("exit", kill);
		const end = (): void => {
			clearTimeout(deadline);
			process.removeListener("exit", kill);
			kill();
			child.stdout.destroy();
			child.unref();
		};
		const deadline = setTimeout(() => {
			end();
			resolve(answers);
		}, options.deadlineMs);
		let output = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			output += chunk;
			for (let at = output.indexOf("\n"); at >= 0; at = output.indexOf("\n")) {
				const [host, answer] = JSON.parse(output.slice(0, at)) as [string, HostAnswer];
				output = output.slice(at + 1);
				answers.set(host, answer);
			}
		});
		child.once("error", (error) => {
			end();
			reject(error);
		});
		child.once("close", () => {
			end();
			resolve(answers);
		});
	});
}
