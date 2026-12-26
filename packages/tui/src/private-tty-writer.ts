import * as fs from "node:fs";
import { closeFdQuietly, openStdoutTty, openVerifiedTtyFd } from "./stdout-tty.ts";

interface PendingWrite {
	buf: Buffer;
	offset: number;
	cb?: (err?: Error | null) => void;
}

function getErrnoCode(error: unknown): string | undefined {
	return error &&
		typeof error === "object" &&
		"code" in error &&
		typeof (error as { code?: unknown }).code === "string"
		? (error as { code: string }).code
		: undefined;
}

/**
 * Private POSIX TTY writer backed by an independent open file description for fd 1's device.
 * Uses synchronous O_NONBLOCK writeSync on the uncontended fast path; on EAGAIN, lazily opens
 * a verified blocking fd and flushes queued bytes through async fs.write on the I/O threadpool.
 */
export class PrivateTtyWriter {
	private readonly ttyPath: string;
	private readonly expectedRdev: number;
	private nonBlockFd: number | undefined;
	private blockingFd: number | undefined;
	private readonly pending: PendingWrite[] = [];
	private flushing = false;
	private disposed = false;
	private onDisposedDrain?: (written: boolean) => void;
	private readonly onError: (error: Error) => void;
	private readonly drainListeners = new Set<() => void>();

	private constructor(ttyPath: string, expectedRdev: number, nonBlockFd: number, onError: (error: Error) => void) {
		this.ttyPath = ttyPath;
		this.expectedRdev = expectedRdev;
		this.nonBlockFd = nonBlockFd;
		this.onError = onError;
	}

	static openForStdout(onError: (error: Error) => void): PrivateTtyWriter | undefined {
		const tty = openStdoutTty(fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
		return tty && new PrivateTtyWriter(tty.path, tty.rdev, tty.fd, onError);
	}

	write(data: string, cb?: (err?: Error | null) => void): boolean {
		const buf = Buffer.from(data, "utf8");
		if (buf.length === 0 || this.nonBlockFd === undefined) {
			cb?.(null);
			return !this.flushing;
		}
		if (this.flushing) {
			this.pending.push({ buf, offset: 0, cb });
			return false;
		}
		const written = this.tryWriteNonBlocking(buf, 0, cb);
		if (written === "done") {
			cb?.(null);
			return true;
		}
		if (written === "error") return false;
		this.pending.push({ buf, offset: written, cb });
		this.flushing = true;
		this.pumpAsync();
		return false;
	}

	once(event: "drain", listener: () => void): this {
		if (event === "drain") this.drainListeners.add(listener);
		return this;
	}

	off(event: "drain", listener: () => void): this {
		if (event === "drain") this.drainListeners.delete(listener);
		return this;
	}

	emit(event: "error", error: Error): boolean {
		if (event === "error") this.onError(error);
		return true;
	}

	/**
	 * False when nothing is left to write; otherwise the queue is still written out, and `onEnd` is told whether it all
	 * got out or the terminal refused it.
	 */
	dispose(onEnd?: (written: boolean) => void): boolean {
		this.disposed = true;
		this.drainListeners.clear();
		if (!this.flushing) {
			this.closeFds();
			return false;
		}
		this.onDisposedDrain = onEnd;
		return true;
	}

	private tryWriteNonBlocking(
		buf: Buffer,
		startOffset: number,
		cb?: (err?: Error | null) => void,
	): "done" | "error" | number {
		const fd = this.nonBlockFd;
		if (fd === undefined) return "done";
		let offset = startOffset;
		while (offset < buf.length) {
			try {
				const n = fs.writeSync(fd, buf, offset, buf.length - offset);
				if (n <= 0) return offset;
				offset += n;
			} catch (error) {
				const code = getErrnoCode(error);
				if (code === "EAGAIN" || code === "EWOULDBLOCK") return offset;
				if (code === "EINTR") continue;
				const err = error instanceof Error ? error : new Error(String(error));
				cb?.(err);
				this.onError(err);
				return "error";
			}
		}
		return "done";
	}

	private drainPendingNonBlocking(): boolean {
		while (this.pending.length > 0) {
			const head = this.pending[0];
			if (!head) break;
			const result = this.tryWriteNonBlocking(head.buf, head.offset, head.cb);
			if (result === "done") {
				this.pending.shift();
				head.cb?.(null);
				continue;
			}
			if (result === "error") {
				this.pending.shift();
				this.abortPending(new Error("Terminal write failed"));
				return false;
			}
			head.offset = result;
			return true;
		}
		return true;
	}

	private pumpAsync(): void {
		const head = this.pending[0];
		if (!head) {
			this.finishFlush();
			return;
		}
		if (this.blockingFd === undefined) {
			this.blockingFd = openVerifiedTtyFd(this.ttyPath, this.expectedRdev, fs.constants.O_WRONLY);
			if (this.blockingFd === undefined) {
				this.abortFlush(new Error("Failed to open private stdout TTY for async drain"));
				return;
			}
		}
		fs.write(this.blockingFd, head.buf, head.offset, head.buf.length - head.offset, null, (err, bytesWritten) => {
			if (err) {
				if (getErrnoCode(err) === "EINTR") {
					this.pumpAsync();
					return;
				}
				this.abortFlush(err);
				return;
			}
			head.offset += bytesWritten;
			if (head.offset >= head.buf.length) {
				this.pending.shift();
				head.cb?.(null);
			}
			if (!this.drainPendingNonBlocking()) {
				this.flushing = false;
				if (this.disposed) this.finishDisposed(false);
				return;
			}
			if (this.pending.length > 0) this.pumpAsync();
			else this.finishFlush();
		});
	}

	private abortFlush(err: Error): void {
		this.abortPending(err);
		this.flushing = false;
		if (this.disposed) this.finishDisposed(false);
		this.onError(err);
	}

	private abortPending(err: Error): void {
		while (this.pending.length > 0) this.pending.shift()?.cb?.(err);
	}

	private finishFlush(): void {
		this.flushing = false;
		if (this.disposed) {
			this.finishDisposed(true);
			return;
		}
		const listeners = [...this.drainListeners];
		this.drainListeners.clear();
		for (const listener of listeners) listener();
	}

	private finishDisposed(written: boolean): void {
		const onEnd = this.onDisposedDrain;
		this.onDisposedDrain = undefined;
		this.closeFds();
		onEnd?.(written);
	}

	private closeFds(): void {
		closeFdQuietly(this.nonBlockFd);
		this.nonBlockFd = undefined;
		closeFdQuietly(this.blockingFd);
		this.blockingFd = undefined;
	}
}
