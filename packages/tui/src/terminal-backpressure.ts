import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";

export interface DrainableStream {
	write(chunk: string): boolean;
	once(event: "drain", listener: () => void): unknown;
	off(event: "drain", listener: () => void): unknown;
	emit(event: "error", error: Error): boolean;
}

interface BlockingHandle {
	setBlocking?: (blocking: boolean) => void;
}

function getBlockingHandle(stream: object): BlockingHandle | undefined {
	const handle = Reflect.get(stream, "_handle");
	if (handle && typeof handle === "object" && typeof Reflect.get(handle, "setBlocking") === "function") {
		return handle as BlockingHandle;
	}
	return undefined;
}

function isRunningOnBun(): boolean {
	return "Bun" in globalThis;
}

function resolveStdoutTtyPath(): string | undefined {
	if (process.platform === "linux") {
		try {
			const target = fs.readlinkSync("/proc/self/fd/1");
			if (!target.startsWith("/") || target.endsWith(" (deleted)")) return undefined;
			return target;
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			return undefined;
		}
	}
	if (process.platform === "darwin") {
		try {
			const output = execFileSync("/usr/bin/tty", [], {
				stdio: [1, "pipe", "ignore"],
				encoding: "utf8",
				timeout: 1000,
			}).trim();
			return output.startsWith("/") ? output : undefined;
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			return undefined;
		}
	}
	return undefined;
}

function openPrivateStdoutTtyFd(): number | undefined {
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

	let fd: number;
	try {
		fd = fs.openSync(ttyPath, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
	} catch (error) {
		if (!(error instanceof Error)) throw error;
		return undefined;
	}
	try {
		const privStat = fs.fstatSync(fd);
		if (!privStat.isCharacterDevice() || privStat.rdev !== fd1Stat.rdev) {
			fs.closeSync(fd);
			return undefined;
		}
		return fd;
	} catch (error) {
		try {
			fs.closeSync(fd);
		} catch {}
		if (!(error instanceof Error)) throw error;
		return undefined;
	}
}

export class WriteBackpressureTracker {
	private readonly defaultStream: DrainableStream;
	private activeStream: DrainableStream;
	private privateSocket?: net.Socket;
	private backpressured = false;
	private nonBlockingApplied = false;
	private drainHandler?: () => void;
	private readonly drainListeners = new Set<() => void>();

	constructor(stream: DrainableStream) {
		this.defaultStream = stream;
		this.activeStream = stream;
	}

	enableNonBlocking(): void {
		if (this.nonBlockingApplied || this.privateSocket) return;
		const isTty = Reflect.get(this.defaultStream, "isTTY") === true;
		if (!isTty) return;

		if (isRunningOnBun() && process.platform !== "win32") {
			// Bun mutates O_NONBLOCK directly on inherited fd 1 (shared with the parent shell's
			// open file description). Reopen fd 1's exact terminal device (verified by st_rdev)
			// into a private open file description so SIGKILL/Ctrl-Z/backpressured exit cannot
			// mutate the parent shell and redirected stdout never writes to the wrong tty.
			const fd = openPrivateStdoutTtyFd();
			if (fd === undefined) return;
			try {
				const socket = new net.Socket({ fd, writable: true, readable: false });
				socket.on("error", (error: Error) => {
					this.defaultStream.emit("error", error);
				});
				this.privateSocket = socket;
				this.activeStream = socket;
			} catch (error) {
				try {
					fs.closeSync(fd);
				} catch {}
				if (!(error instanceof Error)) throw error;
			}
			return;
		}

		const handle = getBlockingHandle(this.defaultStream);
		if (!handle?.setBlocking) return;
		try {
			handle.setBlocking(false);
			this.nonBlockingApplied = true;
		} catch (error) {
			if (!(error instanceof Error)) throw error;
		}
	}

	hasPrivateStream(): boolean {
		return this.privateSocket !== undefined;
	}

	write(data: string, fallbackWriter: (chunk: string) => boolean): boolean {
		const accepted = this.privateSocket ? this.privateSocket.write(data) : fallbackWriter(data);
		if (accepted === false) this.recordWriteResult(false);
		return accepted;
	}

	writeWithCallback(data: string, cb?: (err?: Error | null) => void): boolean {
		const stream = this.privateSocket;
		if (!stream) return true;
		const accepted = cb ? stream.write(data, cb) : stream.write(data);
		if (accepted === false) this.recordWriteResult(false);
		return accepted;
	}

	recordWriteResult(accepted: boolean): void {
		if (accepted || this.backpressured) return;
		this.backpressured = true;
		const stream = this.activeStream;
		const handler = () => {
			if (this.drainHandler !== handler) return;
			this.drainHandler = undefined;
			this.backpressured = false;
			const pending = [...this.drainListeners];
			this.drainListeners.clear();
			for (const listener of pending) listener();
		};
		this.drainHandler = handler;
		stream.once("drain", handler);
	}

	isBackpressured(): boolean {
		return this.backpressured;
	}

	onDrain(listener: () => void): () => void {
		this.drainListeners.add(listener);
		return () => {
			this.drainListeners.delete(listener);
		};
	}

	waitForDrain(timeoutMs: number): Promise<boolean> {
		if (!this.backpressured) return Promise.resolve(true);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const unsubscribe = this.onDrain(() => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				resolve(true);
			});
			const timer = setTimeout(
				() => {
					if (settled) return;
					settled = true;
					unsubscribe();
					resolve(false);
				},
				Math.max(0, timeoutMs),
			);
			timer.unref();
		});
	}

	dispose(): void {
		const wasBackpressured = this.backpressured;
		if (this.drainHandler) {
			this.activeStream.off("drain", this.drainHandler);
			this.drainHandler = undefined;
		}
		this.backpressured = false;
		this.drainListeners.clear();
		if (this.privateSocket) {
			const socket = this.privateSocket;
			this.privateSocket = undefined;
			this.activeStream = this.defaultStream;
			// Unref + end lets buffered final frame and terminal reset flush if the PTY drains,
			// without keeping the event loop alive when the PTY never drains.
			socket.unref();
			socket.end();
			return;
		}
		if (this.nonBlockingApplied) {
			this.nonBlockingApplied = false;
			if (!wasBackpressured) {
				try {
					getBlockingHandle(this.defaultStream)?.setBlocking?.(true);
				} catch (error) {
					if (!(error instanceof Error)) throw error;
				}
			}
		}
	}
}
