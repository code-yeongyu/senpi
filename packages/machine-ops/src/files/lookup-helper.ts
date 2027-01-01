import { type ChildProcessByStdio, spawn } from "node:child_process";
import { parse } from "node:path";
import type { Readable, Writable } from "node:stream";
import { MachineOpError } from "../errors.ts";
import { LOOKUP_PROGRAM } from "./automount-realpath.ts";
import { depthWithin, segmentsOf } from "./automount-trigger.ts";
import { readMountTable } from "./mount-table.ts";
import { RUNTIME_CHILD_ENV, runtimeChildFolder } from "./runtime-child.ts";

/** What a lookup tells about a file: the part of `fs.Stats` that crosses the pipe. */
export interface FileFacts {
	readonly file: boolean;
	readonly directory: boolean;
	readonly uid: number;
	readonly mode: number;
	readonly size: number;
	readonly mtimeMs: number;
	readonly ino: number;
	readonly dev: number;
}

export interface SmallFile {
	readonly facts: FileFacts;
	/** Absent when it is not a regular file or is larger than asked for. */
	readonly text?: string;
}

/** The device and inode of a file, exact and as decimal text. */
export interface FileIdentityText {
	readonly dev: string;
	readonly ino: string;
}

/** The answer each lookup gives. A failed one rejects with an error that carries the filesystem's own code. */
export interface LookupAnswers {
	canonical: string;
	realpath: string;
	access: true;
	stat: FileFacts;
	lstat: FileFacts;
	read: SmallFile;
	identity: FileIdentityText;
}

export interface LookupHelper {
	/** Asks the helper process; `cancelled` tells that nobody waits for the answer any more. */
	ask<Op extends keyof LookupAnswers>(
		op: Op,
		path: string,
		maxBytes: number,
		cancelled: () => boolean,
	): Promise<LookupAnswers[Op]>;
	/** Keeps the process until the result is called; it is started by the first lookup and ends with its last user. */
	use(): () => void;
	/** Whether a mount is known not to answer at the moment. */
	anyDead(): boolean;
}

/** A lookup that is in flight in this process, and may itself be the one that hangs. */
export interface LookupInFlight {
	readonly path: string;
	readonly ended: Promise<unknown>;
}

export interface LookupHelperOptions {
	readonly inFlight?: () => LookupInFlight | undefined;
}

/** How long one name on the way may take before its mount counts as not answering. */
const STEP_DEADLINE_MS = 1000;
/** After a blocked event loop the deadline fires before an answer that is already there is delivered. */
const LATE_ANSWER_MS = 50;
/** How long a helper may take to start and to name the first folder it looks at; a busy machine needs more than a second. */
const START_DEADLINE_MS = 10_000;
/** How long a killed helper may take to go. One that stays is held by the mount. */
const KILL_GRACE_MS = 200;

/** The mount that holds `path`, from the mount table alone; the root of the path when the table does not tell. */
async function mountOf(path: string): Promise<string> {
	const names = segmentsOf(path);
	let mount = parse(path).root;
	let deepest = 0;
	for (const { mountPoint } of await readMountTable()) {
		const depth = depthWithin(mountPoint, names, process.platform !== "linux");
		if (depth === undefined || depth <= deepest) continue;
		deepest = depth;
		mount = mountPoint;
	}
	return mount;
}

const doesNotAnswer = (mount: string): MachineOpError =>
	new MachineOpError("policy_denied", `the file system at ${mount} does not answer`);

type Answer = { readonly value?: unknown; readonly code?: string; readonly dead?: string; readonly own?: true };

/** One helper process and the one request it works on. */
class HelperProcess {
	readonly gone: Promise<void>;
	/** The name the request in work touches, once it has said so. */
	at: string | undefined;
	private pending: { resolve(answer: Answer): void; reject(error: unknown): void } | undefined;
	private step: ReturnType<typeof setTimeout> | undefined;
	private readonly child: ChildProcessByStdio<Writable, Readable, null>;

	constructor() {
		const child = spawn(process.execPath, ["-e", LOOKUP_PROGRAM], {
			cwd: runtimeChildFolder(),
			stdio: ["pipe", "pipe", "ignore"],
			env: RUNTIME_CHILD_ENV,
			windowsHide: true,
		});
		this.child = child;
		const kill = (): void => this.kill();
		process.once("exit", kill);
		this.gone = new Promise((resolve) => {
			const end = (why: string) => {
				process.removeListener("exit", kill);
				this.fail(new MachineOpError("policy_denied", why));
				resolve();
			};
			child.once("error", (error: NodeJS.ErrnoException) =>
				end(`the lookup helper could not be started (${error.code ?? error.message})`),
			);
			child.once("exit", () => end("the lookup helper ended before it answered"));
		});
		// A write to a helper that is already gone fails here; its `exit` reports it.
		child.stdin.on("error", () => {});
		let output = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			output += chunk;
			for (let end = output.indexOf("\n"); end >= 0; end = output.indexOf("\n")) {
				const message = JSON.parse(output.slice(0, end)) as Answer & { readonly at?: string };
				output = output.slice(end + 1);
				if (message.at === undefined) this.settle(message);
				else this.touches(message.at);
			}
		});
	}

	request(message: object): Promise<Answer> {
		return new Promise((resolve, reject) => {
			this.pending = { resolve, reject };
			this.step = setTimeout(
				() => this.fail(new MachineOpError("policy_denied", "the lookup helper did not start in time")),
				START_DEADLINE_MS,
			);
			this.child.stdin.write(`${JSON.stringify(message)}\n`);
		});
	}

	/** Kills the process. One that waits for a dead mount in the kernel stays until the mount answers: see `gone`. */
	kill(): void {
		this.child.kill("SIGKILL");
		this.child.stdin.destroy();
		this.child.stdout.destroy();
		this.child.unref();
		this.fail(new MachineOpError("policy_denied", "the lookup helper was stopped"));
	}

	private touches(name: string): void {
		this.at = name;
		clearTimeout(this.step);
		const fail = (): void => this.fail(new MachineOpError("policy_denied", "no answer"));
		this.step = setTimeout(() => {
			this.step = setTimeout(fail, LATE_ANSWER_MS);
		}, STEP_DEADLINE_MS);
	}

	private settle(answer: Answer): void {
		clearTimeout(this.step);
		this.at = undefined;
		this.pending?.resolve(answer);
		this.pending = undefined;
	}

	private fail(error: MachineOpError): void {
		clearTimeout(this.step);
		this.pending?.reject(error);
		this.pending = undefined;
	}
}

/**
 * Lookups in a child process, for a caller that may not risk a thread of this process: one that waits for a mount that
 * never answers keeps its thread for good (senpi#7157). Such a mount can hold the child too, against a kill, because a
 * lookup that already hangs may own the kernel's lock on the folder. So a mount is asked once: when a name does not
 * answer in time, everything on its mount is refused without another lookup, until the lookups that hang have ended.
 */
export function createLookupHelper(options: LookupHelperOptions = {}): LookupHelper {
	const dead = new Map<string, symbol>();
	/** One entry per user, settled when it is done. */
	const uses = new Set<Promise<void>>();
	let running: HelperProcess | undefined;
	let queue: Promise<unknown> = Promise.resolve();

	/**
	 * Ends a process that hangs at `at`, and marks the mount for as long as something hangs on it, and at least for the
	 * calls under way, so that they do not wait for it one after the other. When the table knows no mount below the root,
	 * only `at` itself is marked: the rest of the root filesystem may well answer.
	 */
	const giveUp = async (helper: HelperProcess, at: string): Promise<string> => {
		const inFlight = options.inFlight?.();
		const underWay = [...uses];
		helper.kill();
		const mount = await mountOf(at);
		const separate = mount !== parse(at).root;
		const here = inFlight && separate && (await mountOf(inFlight.path)) === mount;
		let left = false;
		void helper.gone.then(() => {
			left = true;
		});
		await Promise.race([helper.gone, new Promise((resolve) => setTimeout(resolve, KILL_GRACE_MS))]);
		const root = separate ? mount : at;
		// The last call ended while a name was looked up that answers: there is nothing to remember.
		if (left && !here && uses.size === 0) return root;
		const mark = Symbol(root);
		dead.set(root, mark);
		void Promise.all([helper.gone, here ? inFlight.ended.catch(() => undefined) : undefined, ...underWay]).then(
			() => {
				if (dead.get(root) === mark) dead.delete(root);
			},
		);
		return root;
	};
	const start = (): HelperProcess => {
		let helper: HelperProcess;
		try {
			helper = new HelperProcess();
		} catch (cause) {
			// A synchronous spawn failure is not a filesystem answer about the requested path (senpi#9608).
			throw new MachineOpError("policy_denied", "the lookup helper could not be started", { cause });
		}
		// One that ends between two requests answers nothing any more; the next lookup starts another.
		void helper.gone.then(() => {
			if (running === helper) running = undefined;
		});
		return helper;
	};
	const lookUp = async (op: string, path: string, maxBytes: number): Promise<unknown> => {
		const helper = (running ??= start());
		let answer: Answer;
		try {
			answer = await helper.request({ op, path, maxBytes, dead: [...dead.keys()] });
		} catch (error) {
			if (running === helper) running = undefined;
			if (helper.at === undefined) {
				helper.kill();
				throw error;
			}
			throw doesNotAnswer(await giveUp(helper, helper.at));
		}
		if (answer.dead !== undefined) throw doesNotAnswer(answer.dead);
		if (answer.own)
			throw new MachineOpError("policy_denied", `${path} names the process that asks; only that process can answer`);
		if (answer.code !== undefined) throw Object.assign(new Error(answer.code), { code: answer.code });
		return answer.value;
	};
	return {
		ask: <Op extends keyof LookupAnswers>(op: Op, path: string, maxBytes: number, cancelled: () => boolean) => {
			// One request at a time: the next one must know which mount the one before it found dead.
			const answer = queue.then(() => {
				if (cancelled()) throw new MachineOpError("policy_denied", "the check is over");
				return lookUp(op, path, maxBytes);
			});
			queue = answer.catch(() => undefined);
			return answer as Promise<LookupAnswers[Op]>;
		},
		use: () => {
			const { promise, resolve } = Promise.withResolvers<void>();
			uses.add(promise);
			return () => {
				if (!uses.delete(promise)) return;
				resolve();
				if (uses.size > 0) return;
				running?.kill();
				running = undefined;
			};
		},
		anyDead: () => dead.size > 0,
	};
}
