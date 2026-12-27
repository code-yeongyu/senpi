import type { AssistantMessage, Tool } from "../types.ts";
import type { RecoveryStreamParser } from "./protocols/anthropic-xml/recovery-stream.ts";
import { createAntmlInvokeRecoveryStreamParser } from "./protocols/antml/recovery-stream.ts";
import { createRecoveryCodeMask, type RecoveryCodeMaskSegment } from "./recovery-code-mask.ts";
import { appendRecoveryDiagnostic } from "./recovery-diagnostics.ts";
import type { RecoveryNativeProjection } from "./recovery-native-projection.ts";
import type { StreamMessageProjection } from "./stream-wrapper-shared.ts";
import type { StreamParserEvent, RecoveryProtocol } from "./types.ts";

/** Owns one ordinary assistant text block's mask/parser/projection lifecycle. */
export class RecoveryTextProjection {
	private readonly projection: StreamMessageProjection;
	private readonly nativeProjection: RecoveryNativeProjection;
	private readonly innerIndex: number;
	private readonly parser: RecoveryStreamParser;
	private readonly protocol: RecoveryProtocol;
	private readonly mask = createRecoveryCodeMask();
	private activeInvoke = false;
	private textBuffer = "";
	private received = "";
	private sawToolCall = false;
	private finished = false;

	constructor(
		tools: readonly Tool[],
		projection: StreamMessageProjection,
		nativeProjection: RecoveryNativeProjection,
		innerIndex: number,
		options: {
			createParser?: (tools: readonly Tool[]) => RecoveryStreamParser;
			protocol?: RecoveryProtocol;
		} = {},
	) {
		this.projection = projection;
		this.nativeProjection = nativeProjection;
		this.innerIndex = innerIndex;
		this.parser = (options.createParser ?? createAntmlInvokeRecoveryStreamParser)(tools);
		this.protocol = options.protocol ?? "antml";
	}

	start(source: AssistantMessage): boolean {
		const outerIndex = this.projection.startText(this.innerIndex, source.content[this.innerIndex]);
		return this.nativeProjection.startText(this.innerIndex, outerIndex);
	}

	feed(text: string): boolean {
		this.received += text;
		for (let index = 0; index < text.length; index += 1) {
			const character = text.charAt(index);
			const options = this.activeInvoke || this.parser.inArguments ? { activeInvoke: true } : undefined;
			for (const segment of this.mask.feed(character, options)) this.processSegment(segment);
		}
		this.flushText();
		return this.sawToolCall;
	}

	/** Responses may supply the entire answer, or just its missing tail, at output_item.done. */
	complete(content: string, source: AssistantMessage): boolean {
		if (content.startsWith(this.received)) {
			this.feed(content.slice(this.received.length));
		} else if (this.pendingReplay) {
			// A terminal correction invalidates a held candidate.
			this.projectParserEvents(this.parser.interrupt());
		}
		const original = source.content[this.innerIndex];
		const projected = this.projection.message.content.at(-1);
		if (
			original?.type === "text" &&
			original.textSignature &&
			projected?.type === "text" &&
			projected.text === content
		) {
			projected.textSignature = original.textSignature;
		}
		return this.sawToolCall;
	}

	get pendingReplay(): boolean {
		return this.parser.inArguments === true;
	}

	finish(normalStop = false): boolean {
		if (this.finished) return this.sawToolCall;
		for (const segment of this.mask.finish()) this.processSegment(segment);
		const replay = this.pendingReplay;
		if (replay && !normalStop) this.projectParserEvents(this.parser.interrupt());
		this.projectParserEvents(this.parser.finish(), replay ? "replay" : this.protocol);
		this.flushText();
		this.projection.finishText();
		this.nativeProjection.extendText(this.innerIndex);
		this.finished = true;
		return this.sawToolCall;
	}

	private processSegment(segment: RecoveryCodeMaskSegment): void {
		if (segment.recoveryBoundary) this.projectParserEvents(this.parser.interrupt());
		if (segment.scan) this.projectParserEvents(this.parser.feed(segment.text));
		else this.textBuffer += segment.text;
	}

	private projectParserEvents(events: readonly StreamParserEvent[], protocol = this.protocol): void {
		for (const event of this.nativeProjection.assignRecoveredIds(events, protocol)) {
			if (event.type === "text") {
				this.textBuffer += event.text;
				continue;
			}
			this.flushText();
			const result = this.projection.projectParserEvents([event]);
			this.sawToolCall = this.sawToolCall || result.sawToolCall;
			if (event.type === "toolcall_start") this.activeInvoke = true;
			if (event.type === "toolcall_end") {
				this.activeInvoke = false;
				for (const toolCall of result.completedToolCalls) {
					appendRecoveryDiagnostic(this.projection, toolCall, protocol);
				}
			}
		}
		this.nativeProjection.extendText(this.innerIndex);
	}

	private flushText(): void {
		if (this.textBuffer.length === 0) return;
		this.projection.projectParserEvents([{ type: "text", text: this.textBuffer }]);
		this.textBuffer = "";
	}
}
