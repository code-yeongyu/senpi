import { type ChildProcess, spawn } from "node:child_process";
import { isAbsolute, sep } from "node:path";
import { RUNTIME_CHILD_ENV, runtimeChildFolder } from "./runtime-child.ts";

/** How long a path under an automount trigger may take to mount and resolve before it counts as unanswered. */
const AUTOMOUNT_RESOLUTION_DEADLINE_MS = 5000;

/** Where a path under an automount trigger really leads, as a short-lived child process found it. */
export type AutomountRealpath =
	| { readonly kind: "resolved"; readonly path: string }
	| { readonly kind: "failed"; readonly code: string }
	| { readonly kind: "unanswered"; readonly reason?: "recently_unanswered" | "helper_limit" };

export interface AutomountRealpathOptions {
	readonly deadlineMs?: number;
	/** The program that prints the answer; tests stand in one that never answers. */
	readonly command?: (path: string) => { readonly command: string; readonly args: readonly string[] };
	readonly onSpawn?: (child: ChildProcess) => void;
}

// The child's whole program, shared by the one-shot automount resolver below and the lookup helper (`lookup-helper.ts`):
// `canonicalizeByOpening` (policy/filesystem.ts) and a few single lookups, all synchronous. With a path as its argument it
// answers one JSON line and ends; without one it answers a line per request from stdin until stdin closes. It runs on
// this process's own executable: `-e` works the same under node, bun, Electron (ELECTRON_RUN_AS_NODE) and a compiled
// senpi binary (BUN_BE_BUN).
export const LOOKUP_PROGRAM = `
const fs = require("node:fs");
const path = require("node:path");
const missing = (error) => error && (error.code === "ENOENT" || error.code === "ENOTDIR");
function canonical(filePath, links) {
	if (links > 40) throw Object.assign(new Error("too many links"), { code: "ELOOP" });
	const rest = [];
	for (let current = filePath; ; ) {
		try {
			return path.resolve(fs.realpathSync.native(current), ...rest.slice().reverse());
		} catch (error) {
			if (!missing(error)) throw error;
		}
		try {
			if (fs.lstatSync(current).isSymbolicLink()) {
				const target = path.resolve(path.dirname(current), fs.readlinkSync(current), ...rest.slice().reverse());
				return canonical(target, links + 1);
			}
		} catch (error) {
			if (!missing(error)) throw error;
		}
		const parent = path.dirname(current);
		if (parent === current) return filePath;
		rest.push(path.basename(current));
		current = parent;
	}
}
const codeOf = (error) => String((error && error.code) || "EIO");
const facts = (stats) => ({
	file: stats.isFile(), directory: stats.isDirectory(), uid: stats.uid, mode: stats.mode,
	size: stats.size, mtimeMs: stats.mtimeMs, ino: stats.ino, dev: stats.dev,
});
function read(file, maxBytes) {
	const before = fs.lstatSync(file);
	if (!before.isFile()) return { facts: facts(before) };
	const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants;
	const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
	try {
		const stats = fs.fstatSync(fd);
		if (!stats.isFile() || stats.size > maxBytes) return { facts: facts(stats) };
		const buffer = Buffer.alloc(stats.size);
		return { facts: facts(stats), text: buffer.toString("utf8", 0, fs.readSync(fd, buffer, 0, stats.size, 0)) };
	} finally {
		fs.closeSync(fd);
	}
}
const say = (message) => fs.writeSync(1, JSON.stringify(message) + "\\n");
const fold = (text) => (process.platform === "linux" ? text : text.normalize("NFC").toLowerCase());
const within = (root, file) => {
	const base = fold(root);
	return fold(file) === base || fold(file).startsWith(base.endsWith(path.sep) ? base : base + path.sep);
};
// Touches the names on the way one by one and says which one is next, so the parent knows where a lookup hangs. Links are
// read here and their target is compared first: the mount in request.dead that the path leads into is never touched.
const ownProcess = new Error("the path names the asking process");
function firstDead(request) {
	const split = (text) => text.split(process.platform === "win32" ? /[\\\\/]+/ : "/").filter((name) => name && name !== ".");
	const follow = request.op !== "lstat" && request.op !== "read";
	const rest = (file) => split(file.slice(path.parse(file).root.length));
	let at = path.parse(request.path).root;
	let todo = rest(request.path);
	for (let links = 0; todo.length > 0; ) {
		const name = todo.shift();
		const next = path.join(at, name);
		const dead = request.dead.find((root) => within(root, next));
		if (dead !== undefined) return dead;
		// A name of the asking process is resolved by that process.
		if (next === "/proc/self" || next === "/proc/thread-self") throw ownProcess;
		say({ at: next });
		let target;
		try {
			if (fs.lstatSync(next).isSymbolicLink() && (follow || todo.length > 0)) target = fs.readlinkSync(next);
		} catch {
			return undefined; // The lookup itself reports it.
		}
		if (target === undefined) at = next;
		else {
			if (++links > 40) return undefined;
			if (path.isAbsolute(target)) at = path.parse(target).root;
			todo = [...(path.isAbsolute(target) ? rest(target) : split(target)), ...todo];
		}
	}
	return undefined;
}
const lookups = {
	canonical: (request) => canonical(request.path, 0),
	realpath: (request) => fs.realpathSync.native(request.path),
	access: (request) => (fs.accessSync(request.path), true),
	stat: (request) => facts(fs.statSync(request.path)),
	lstat: (request) => facts(fs.lstatSync(request.path)),
	read: (request) => read(request.path, request.maxBytes),
	// As text: a JSON number would round a 64-bit inode.
	identity: (request) => {
		const { dev, ino } = fs.statSync(request.path, { bigint: true });
		return { dev: String(dev), ino: String(ino) };
	},
};
if (process.argv[1] !== undefined) {
	let answer;
	try {
		answer = { path: canonical(process.argv[1], 0) };
	} catch (error) {
		answer = { code: codeOf(error) };
	}
	process.stdout.write(JSON.stringify(answer));
} else {
	let pending = "";
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (chunk) => {
		pending += chunk;
		for (let end = pending.indexOf("\\n"); end >= 0; end = pending.indexOf("\\n")) {
			const request = JSON.parse(pending.slice(0, end));
			pending = pending.slice(end + 1);
			let answer;
			try {
				const dead = firstDead(request);
				answer = dead === undefined ? { value: lookups[request.op](request) } : { dead };
			} catch (error) {
				answer = error === ownProcess ? { own: true } : { code: codeOf(error) };
			}
			say(answer);
		}
	});
}
`;

const resolverCommand = (path: string): { command: string; args: readonly string[] } => ({
	command: process.execPath,
	args: ["-e", LOOKUP_PROGRAM, path],
});

function parseAnswer(text: string): AutomountRealpath {
	try {
		const answer: unknown = JSON.parse(text);
		if (typeof answer === "object" && answer !== null) {
			const path = Reflect.get(answer, "path");
			if (typeof path === "string") return { kind: "resolved", path };
			const code = Reflect.get(answer, "code");
			if (typeof code === "string") return { kind: "failed", code };
		}
	} catch {
		// A child that died before answering, or printed something else, answered nothing usable.
	}
	return { kind: "failed", code: "EIO" };
}

/**
 * Resolve `path` (symlinks followed, missing descendants appended) in a child process killed at the deadline.
 *
 * A path under an automount trigger must never reach a filesystem call in this process: an automounter that does not
 * answer keeps such a call, and the shared filesystem-pool thread it runs on, forever (senpi#7157). A child blocked the
 * same way holds only itself; it is killed at the deadline and the path is unanswered. One that answers has mounted the
 * share, so the answer is where the following I/O will really land.
 */
export function realpathOutOfProcess(path: string, options: AutomountRealpathOptions = {}): Promise<AutomountRealpath> {
	// The child has a working folder of its own, so a relative path gets this process's. Joined, not normalized: only the
	// kernel knows where `..` behind a symlink leads.
	const { command, args } = (options.command ?? resolverCommand)(
		isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`,
	);
	return new Promise((settle) => {
		const child = spawn(command, args, {
			cwd: runtimeChildFolder(),
			stdio: ["ignore", "pipe", "ignore"],
			env: RUNTIME_CHILD_ENV,
			windowsHide: true,
		});
		options.onSpawn?.(child);
		let output = "";
		const deadline = setTimeout(() => {
			child.kill("SIGKILL");
			settle({ kind: "unanswered" });
		}, options.deadlineMs ?? AUTOMOUNT_RESOLUTION_DEADLINE_MS);
		child.stdout?.setEncoding("utf8");
		child.stdout?.on("data", (chunk: string) => {
			output += chunk;
		});
		child.once("error", (error: NodeJS.ErrnoException) => {
			clearTimeout(deadline);
			settle({ kind: "failed", code: error.code ?? "EIO" });
		});
		child.once("close", () => {
			clearTimeout(deadline);
			settle(parseAnswer(output));
		});
	});
}
