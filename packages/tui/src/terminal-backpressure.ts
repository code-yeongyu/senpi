export interface DrainableStream {
	once(event: "drain", listener: () => void): unknown;
	off(event: "drain", listener: () => void): unknown;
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

export class WriteBackpressureTracker {
	private readonly stream: DrainableStream;
	private backpressured = false;
	private nonBlockingApplied = false;
	private drainHandler?: () => void;
	private readonly drainListeners = new Set<() => void>();

	constructor(stream: DrainableStream) {
		this.stream = stream;
	}

	enableNonBlocking(): void {
		if (this.nonBlockingApplied) return;
		const handle = getBlockingHandle(this.stream);
		if (!handle?.setBlocking) return;
		try {
			handle.setBlocking(false);
			this.nonBlockingApplied = true;
		} catch (error) {
			if (!(error instanceof Error)) throw error;
		}
	}

	recordWriteResult(accepted: boolean): void {
		if (accepted || this.backpressured) return;
		this.backpressured = true;
		const handler = () => {
			if (this.drainHandler !== handler) return;
			this.drainHandler = undefined;
			this.backpressured = false;
			const pending = [...this.drainListeners];
			this.drainListeners.clear();
			for (const listener of pending) listener();
		};
		this.drainHandler = handler;
		this.stream.once("drain", handler);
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
			this.stream.off("drain", this.drainHandler);
			this.drainHandler = undefined;
		}
		this.backpressured = false;
		this.drainListeners.clear();
		if (this.nonBlockingApplied) {
			this.nonBlockingApplied = false;
			// Keep non-blocking when exiting under backpressure so a stalled PTY cannot hang exit.
			if (!wasBackpressured) {
				try {
					getBlockingHandle(this.stream)?.setBlocking?.(true);
				} catch (error) {
					if (!(error instanceof Error)) throw error;
				}
			}
		}
	}
}
