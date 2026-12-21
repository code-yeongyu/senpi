const FRAME_HEADER_LENGTH = 4;
const MAX_UINT32 = 0xffff_ffff;
const PAYLOAD_BLOCK_SIZE = 64 * 1024;

/** Default upper bound for one framed CBOR payload. */
export const DEFAULT_MAX_FRAME_LENGTH = 16 * 1024 * 1024;

export interface FrameDecoderOptions {
	maxFrameLength?: number;
}

export class FrameError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "FrameError";
	}
}

function resolveMaxFrameLength(options: FrameDecoderOptions | undefined): number {
	const value = options?.maxFrameLength ?? DEFAULT_MAX_FRAME_LENGTH;
	if (!Number.isSafeInteger(value) || value < 0 || value > MAX_UINT32) {
		throw new RangeError(`maxFrameLength must be an integer between 0 and ${MAX_UINT32}`);
	}
	return value;
}

/** Prefixes a payload with its unsigned 32-bit big-endian byte length. */
export function encodeFrame(payload: Uint8Array): Uint8Array {
	if (!(payload instanceof Uint8Array)) throw new TypeError("Frame payload must be a Uint8Array");
	if (payload.byteLength > MAX_UINT32) throw new RangeError("Frame payload exceeds the unsigned 32-bit length limit");
	const frame = new Uint8Array(FRAME_HEADER_LENGTH + payload.byteLength);
	const length = payload.byteLength;
	frame[0] = length >>> 24;
	frame[1] = length >>> 16;
	frame[2] = length >>> 8;
	frame[3] = length;
	frame.set(payload, FRAME_HEADER_LENGTH);
	return frame;
}

type DecoderState = "open" | "ended" | "failed";

/** Incrementally splits arbitrary byte chunks into length-prefixed payloads. */
export class FrameDecoder {
	private readonly maxFrameLength: number;
	private headerLength = 0;
	private frameLength = 0;
	private readonly payloadBlocks: Uint8Array[] = [];
	private payloadLength = 0;
	private state: DecoderState = "open";

	constructor(options?: FrameDecoderOptions) {
		this.maxFrameLength = resolveMaxFrameLength(options);
	}

	push(chunk: Uint8Array): Uint8Array[] {
		if (this.state === "ended") throw new FrameError("Frame decoder has ended");
		if (this.state === "failed") throw new FrameError("Frame decoder has failed");
		if (!(chunk instanceof Uint8Array)) throw new TypeError("Frame chunk must be a Uint8Array");

		const frames: Uint8Array[] = [];
		let offset = 0;
		while (offset < chunk.byteLength) {
			if (this.headerLength < FRAME_HEADER_LENGTH) {
				while (this.headerLength < FRAME_HEADER_LENGTH && offset < chunk.byteLength) {
					// Multiplication keeps the high bit of the unsigned length positive.
					this.frameLength = this.frameLength * 256 + chunk[offset++]!;
					this.headerLength++;
				}
				if (this.headerLength < FRAME_HEADER_LENGTH) break;
				if (this.frameLength > this.maxFrameLength) {
					this.fail(`Frame length ${this.frameLength} exceeds configured limit of ${this.maxFrameLength}`);
				}
			}

			const end = offset + (this.frameLength - this.payloadLength);
			if (end > chunk.byteLength) {
				this.bufferPartialPayload(chunk, offset);
				break;
			}
			const tail = offset === 0 && end === chunk.byteLength ? chunk : chunk.subarray(offset, end);
			frames.push(this.completePayload(tail));
			this.resetFrame();
			offset = end;
		}
		return frames;
	}

	end(): void {
		if (this.state === "ended") throw new FrameError("Frame decoder has ended");
		if (this.state === "failed") throw new FrameError("Frame decoder has failed");
		if (this.headerLength !== 0) this.fail("Truncated frame at end of stream");
		this.state = "ended";
	}

	/** Allocate only as bytes arrive. A length prefix alone must not reserve the declared payload. */
	private bufferPartialPayload(chunk: Uint8Array, offset: number): void {
		while (offset < chunk.byteLength) {
			const used = this.payloadLength % PAYLOAD_BLOCK_SIZE;
			if (used === 0) {
				this.payloadBlocks.push(
					new Uint8Array(Math.min(PAYLOAD_BLOCK_SIZE, this.frameLength - this.payloadLength)),
				);
			}
			const block = this.payloadBlocks[this.payloadBlocks.length - 1]!;
			const count = Math.min(block.byteLength - used, chunk.byteLength - offset);
			block.set(offset === 0 && count === chunk.byteLength ? chunk : chunk.subarray(offset, offset + count), used);
			this.payloadLength += count;
			offset += count;
		}
	}

	private completePayload(tail: Uint8Array): Uint8Array {
		// A transport may reuse its input, and Buffer.slice would alias it.
		if (this.payloadLength === 0) return new Uint8Array(tail);

		const first = this.payloadBlocks[0]!;
		const payload = first.byteLength === this.frameLength ? first : new Uint8Array(this.frameLength);
		if (payload !== first) {
			let offset = 0;
			for (const block of this.payloadBlocks) {
				payload.set(block, offset);
				offset += block.byteLength;
			}
		}
		payload.set(tail, this.payloadLength);
		return payload;
	}

	private resetFrame(): void {
		this.headerLength = 0;
		this.frameLength = 0;
		if (this.payloadLength !== 0) {
			this.payloadBlocks.length = 0;
			this.payloadLength = 0;
		}
	}

	private fail(message: string): never {
		this.state = "failed";
		this.resetFrame();
		throw new FrameError(message);
	}
}
