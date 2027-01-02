import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";
import { setImmediate } from "node:timers";

const EXIT_STDIO_GRACE_MS = 250;
/** Chunks stop re-arming the grace this long after `exit`, so the wait ends at most a second after it. */
const EXIT_STDIO_REARM_MS = 750;
const ABORT_EXIT_GRACE_MS = 5000;

export interface WaitForChildProcessOptions {
	/**
	 * Abort when the caller has killed the process and no longer needs its
	 * output. The wait then stops preserving stdio tails (descendants that
	 * survived the kill can no longer hold it open) and resolves as soon as
	 * the process exits, or after `abortExitGraceMs` if it never does.
	 */
	signal?: AbortSignal;
	/** Where the child writes its status, a line, when it answers before it exits. */
	answer?: Readable;
	/** Called when the wait ends although a descendant is still writing: what it writes from then on is thrown away. */
	onOutputCut?: () => void;
	/** Post-abort deadline for `exit` before resolving anyway. Default 5s. */
	abortExitGraceMs?: number;
}

/** Pipes of programs that were left running. Each takes a handle of this process until its program ends. */
const keptPipes = new Set<Readable>();
const MAX_KEPT_PIPES = 128;

/**
 * Keep an inherited pipe empty for whoever still writes to it, without holding this process or telling anyone. Beyond
 * {@link MAX_KEPT_PIPES} the oldest is closed; its program then fails at its next line.
 */
function readOn(stream: Readable & { unref?: () => void }): void {
	if (stream.destroyed || stream.readableEnded) return;
	stream.removeAllListeners("data");
	stream.on("error", () => {});
	stream.resume();
	stream.unref?.();
	keptPipes.add(stream);
	stream.once("close", () => keptPipes.delete(stream));
	const [oldest] = keptPipes;
	if (keptPipes.size > MAX_KEPT_PIPES && oldest !== undefined) {
		keptPipes.delete(oldest);
		oldest.destroy();
	}
}

/**
 * Wait for a child process to terminate without hanging on inherited stdio handles.
 *
 * A short-lived child can `exit` while a detached descendant keeps its stdout/stderr
 * pipe open. We must not resolve and destroy the streams on a fixed deadline measured
 * from `exit`, or output still being written past that deadline is silently lost
 * (earendil-works/pi#5303). Instead, after `exit` we wait for the pipes to fall idle:
 * the grace timer is re-armed on every chunk, so an actively writing descendant keeps
 * us reading, while a quiet inherited handle (e.g. a Windows daemonized descendant
 * that never lets `close` fire) still releases us after the grace elapses. A program left with `&` can print forever,
 * so the re-arming has an end (senpi#10202). Whatever the child itself wrote is in the pipe when it exits, and is read
 * long before that.
 *
 * A pipe that a descendant still holds is read on and thrown away: closing it would end that program at its next line.
 *
 * When `options.signal` aborts, the caller has killed the process and
 * abandoned its output: tail preservation ends, the pipes are destroyed, and
 * the wait resolves on `exit` — or after `abortExitGraceMs` when the kill
 * never lands (uninterruptible IO, failed taskkill).
 */
export function waitForChildProcess(child: ChildProcess, options?: WaitForChildProcessOptions): Promise<number | null> {
	return new Promise((resolve, reject) => {
		let settled = false;
		let exited = false;
		let exitCode: number | null = null;
		let postExitTimer: NodeJS.Timeout | undefined;
		let abortGraceTimer: NodeJS.Timeout | undefined;
		let detachAbortListener: (() => void) | undefined;
		let answered = "";
		let rearmUntil = 0;
		let writesOn = false;
		let stdoutEnded = child.stdout === null;
		let stderrEnded = child.stderr === null;

		const cleanup = () => {
			if (postExitTimer) {
				clearTimeout(postExitTimer);
				postExitTimer = undefined;
			}
			if (abortGraceTimer) {
				clearTimeout(abortGraceTimer);
				abortGraceTimer = undefined;
			}
			if (detachAbortListener) {
				detachAbortListener();
				detachAbortListener = undefined;
			}
			options?.answer?.removeListener("data", onAnswer);
			child.removeListener("error", onError);
			child.removeListener("exit", onExit);
			child.removeListener("close", onClose);
			child.stdout?.removeListener("end", onStdoutEnd);
			child.stderr?.removeListener("end", onStderrEnd);
			child.stdout?.removeListener("data", onData);
			child.stderr?.removeListener("data", onData);
		};

		const finalize = (code: number | null) => {
			if (settled) return;
			settled = true;
			cleanup();
			for (const stream of [child.stdout, child.stderr]) if (stream !== null) readOn(stream);
			options?.answer?.destroy();
			resolve(code);
		};

		const maybeFinalizeAfterExit = () => {
			if (!exited || settled) return;
			if (stdoutEnded && stderrEnded) {
				finalize(exitCode);
			}
		};

		const armIdleTimer = () => {
			if (postExitTimer) clearTimeout(postExitTimer);
			// The turn of the event loop in between reads what is in the pipe, also when the machine was too busy before.
			postExitTimer = setTimeout(
				() =>
					setImmediate(() => {
						if (writesOn && !settled) options?.onOutputCut?.();
						finalize(exitCode);
					}),
				EXIT_STDIO_GRACE_MS,
			);
		};

		const onData = () => {
			// Output is still arriving after exit; defer finalizing so we don't
			// destroy the stream mid-write and truncate the tail.
			if (!exited || settled) return;
			if (performance.now() < rearmUntil) armIdleTimer();
			else writesOn = true;
		};

		const onStdoutEnd = () => {
			stdoutEnded = true;
			maybeFinalizeAfterExit();
		};

		const onStderrEnd = () => {
			stderrEnded = true;
			maybeFinalizeAfterExit();
		};

		const onError = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};

		const onExit = (code: number | null) => {
			exited = true;
			exitCode = code;
			rearmUntil = performance.now() + EXIT_STDIO_REARM_MS;
			maybeFinalizeAfterExit();
			if (!settled) {
				armIdleTimer();
			}
		};

		const onAnswer = (chunk: Buffer) => {
			answered += chunk.toString();
			if (!exited && /^\d+\n/.test(answered)) onExit(Number.parseInt(answered, 10));
		};

		const onClose = (code: number | null) => {
			finalize(code);
		};

		const onAbortRelease = () => {
			// The caller killed the process and abandoned its output: destroy our
			// read ends so surviving descendants cannot re-arm the idle grace
			// forever, then wait only for `exit`, bounded by the abort grace.
			child.stdout?.destroy();
			child.stderr?.destroy();
			stdoutEnded = true;
			stderrEnded = true;
			if (exited) {
				maybeFinalizeAfterExit();
				return;
			}
			abortGraceTimer = setTimeout(() => finalize(exitCode), options?.abortExitGraceMs ?? ABORT_EXIT_GRACE_MS);
		};

		child.stdout?.once("end", onStdoutEnd);
		child.stderr?.once("end", onStderrEnd);
		child.stdout?.on("data", onData);
		child.stderr?.on("data", onData);
		options?.answer?.on("data", onAnswer);
		child.once("error", onError);
		child.once("exit", onExit);
		child.once("close", onClose);

		const abortSignal = options?.signal;
		if (abortSignal) {
			if (abortSignal.aborted) {
				onAbortRelease();
			} else {
				abortSignal.addEventListener("abort", onAbortRelease, { once: true });
				detachAbortListener = () => abortSignal.removeEventListener("abort", onAbortRelease);
			}
		}
	});
}
