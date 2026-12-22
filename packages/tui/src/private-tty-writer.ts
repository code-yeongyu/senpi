import { execFileSync } from "node:child_process";
import * as fs from "node:fs";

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

function resolveStdoutTtyPath(): string | undefined {
	if (process.platform === "linux") {
		try {
			const target = fs.readlinkSync("/proc/self/fd/1");
			return target.startsWith("/") && !target.endsWith(" (deleted)") ? target : undefined;
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			return undefined;
		}
	}
	if (process.platform !== "darwin") return undefined;
	let probeFd: number | undefined;
	try {
		probeFd = fs.openSync("/dev/fd/1", fs.constants.O_RDONLY);
		const output = execFileSync("/usr/bin/tty", [], {
			stdio: [probeFd, "pipe", "ignore"],
			encoding: "utf8",
			timeout: 1000,
		}).trim();
		return output.startsWith("/") ? output : undefined;
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return undefined;
	} finally {
		closeFdQuietly(probeFd);
	}
}

function openVerifiedTtyFd(ttyPath: string, expectedRdev: number, flags: number): number | undefined {
	let fd: number;
	try {
		fd = fs.openSync(ttyPath, flags);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return undefined;
	}
	try {
		const stat = fs.fstatSync(fd);
		if (stat.isCharacterDevice() && stat.rdev === expectedRdev) return fd;
		closeFdQuietly(fd);
		return undefined;
	} catch (error) {
		closeFdQuietly(fd);
		if (!(error instanceof Error)) throw error;
		return undefined;
	}
}

function closeFdQuietly(fd: number | undefined): void {
	if (fd === undefined) return;
	try {
		fs.closeSync(fd);
	} catch {}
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
	private onDisposedDrain?: () => void;
	private readonly onError: (error: Error) => void;
	private readonly drainListeners = new Set<() => void>();

	private constructor(ttyPath: string, expectedRdev: number, nonBlockFd: number, onError: (error: Error) => void) {
		this.ttyPath = ttyPath;
		this.expectedRdev = expectedRdev;
		this.nonBlockFd = nonBlockFd;
		this.onError = onError;
	}

	static openForStdout(onError: (error: Error) => void): PrivateTtyWriter | undefined {
		let fd1Stat: fs.Stats;
		try {
			fd1Stat = fs.fstatSync(1);
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			return undefined;
		}
		if (!fd1Stat.isCharacterDevice()) return undefined;
		const ttyPath = resolveStdoutTtyPath();
		if (!ttyPath) return undefined;
		const nonBlockFd = openVerifiedTtyFd(ttyPath, fd1Stat.rdev, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
		return nonBlockFd === undefined ? undefined : new PrivateTtyWriter(ttyPath, fd1Stat.rdev, nonBlockFd, onError);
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

	dispose(onDrained?: () => void): void {
		this.disposed = true;
		this.drainListeners.clear();
		if (!this.flushing) {
			this.closeFds();
			return;
		}
		this.onDisposedDrain = onDrained;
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
				if (this.disposed) this.closeFds();
				return;
			}
			if (this.pending.length > 0) this.pumpAsync();
			else this.finishFlush();
		});
	}

	private abortFlush(err: Error): void {
		this.abortPending(err);
		this.flushing = false;
		if (this.disposed) this.closeFds();
		this.onError(err);
	}

	private abortPending(err: Error): void {
		while (this.pending.length > 0) this.pending.shift()?.cb?.(err);
	}

	private finishFlush(): void {
		this.flushing = false;
		if (this.disposed) {
			const onDrained = this.onDisposedDrain;
			this.onDisposedDrain = undefined;
			this.closeFds();
			onDrained?.();
			return;
		}
		const listeners = [...this.drainListeners];
		this.drainListeners.clear();
		for (const listener of listeners) listener();
	}

	private closeFds(): void {
		closeFdQuietly(this.nonBlockFd);
		this.nonBlockFd = undefined;
		closeFdQuietly(this.blockingFd);
		this.blockingFd = undefined;
	}
}
