export interface DrainableStream {
	once(event: "drain", listener: () => void): unknown;
	off(event: "drain", listener: () => void): unknown;
}

export class WriteBackpressureTracker {
	private readonly stream: DrainableStream;
	private backpressured = false;
	private drainHandler?: () => void;
	private readonly drainListeners = new Set<() => void>();

	constructor(stream: DrainableStream) {
		this.stream = stream;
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

	dispose(): void {
		if (this.drainHandler) {
			this.stream.off("drain", this.drainHandler);
			this.drainHandler = undefined;
		}
		this.backpressured = false;
		this.drainListeners.clear();
	}
}
