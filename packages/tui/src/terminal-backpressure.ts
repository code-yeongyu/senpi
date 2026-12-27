import { PrivateTtyWriter } from "./private-tty-writer.ts";

export interface DrainableStream {
	write(chunk: string, callback?: (error?: Error | null) => void): boolean;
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

export class WriteBackpressureTracker {
	private readonly defaultStream: DrainableStream;
	private activeStream: DrainableStream;
	private privateWriter?: PrivateTtyWriter;
	private backpressured = false;
	private nonBlockingApplied = false;
	private drainHandler?: () => void;
	private readonly drainListeners = new Set<() => void>();
	private lastPrivateWrite: Promise<boolean> = Promise.resolve(true);

	constructor(stream: DrainableStream) {
		this.defaultStream = stream;
		this.activeStream = stream;
	}

	enableNonBlocking(): void {
		if (this.nonBlockingApplied || this.privateWriter) return;
		const isTty = Reflect.get(this.defaultStream, "isTTY") === true;
		if (!isTty) return;

		if (isRunningOnBun() && process.platform !== "win32") {
			// O_NONBLOCK on inherited fd 1 would also apply to the parent shell, which shares the open file description,
			// and would outlive a SIGKILL. The writer opens its own description of the same terminal instead.
			const writer = PrivateTtyWriter.openForStdout((error) => {
				this.defaultStream.emit("error", error);
			});
			if (!writer) return;
			this.privateWriter = writer;
			this.activeStream = writer;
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
		return this.privateWriter !== undefined;
	}

	write(data: string, fallbackWriter: (chunk: string) => boolean): boolean {
		const accepted = this.privateWriter ? this.privateWriter.write(data) : fallbackWriter(data);
		if (accepted === false) this.recordWriteResult(false);
		return accepted;
	}

	writeWithCallback(data: string, cb?: (err?: Error | null) => void): boolean {
		const writer = this.privateWriter;
		if (!writer) return true;
		const accepted = writer.write(data, cb);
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

	/**
	 * Whether everything written before {@link dispose} got out: false when the terminal refused it. A terminal nobody
	 * reads never settles it.
	 */
	async lastWrite(): Promise<boolean> {
		if (!(await this.lastPrivateWrite)) return false;
		return new Promise((resolve) => this.defaultStream.write("", (error) => resolve(!error)));
	}

	dispose(onDrained?: () => void): void {
		const wasBackpressured = this.backpressured;
		if (this.drainHandler) {
			this.activeStream.off("drain", this.drainHandler);
			this.drainHandler = undefined;
		}
		this.backpressured = false;
		this.drainListeners.clear();
		if (this.privateWriter) {
			const writer = this.privateWriter;
			this.privateWriter = undefined;
			this.activeStream = this.defaultStream;
			this.lastPrivateWrite = new Promise((resolve) => {
				const stillWriting = writer.dispose((written) => {
					if (written && wasBackpressured) onDrained?.();
					resolve(written);
				});
				if (!stillWriting) resolve(true);
			});
			return;
		}
		if (wasBackpressured && onDrained) {
			this.defaultStream.once("drain", onDrained);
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
