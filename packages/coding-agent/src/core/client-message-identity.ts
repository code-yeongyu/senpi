import type { ImageContent } from "@earendil-works/pi-ai";
import { z } from "zod";
import type { InputAttribution, InputSource } from "./extensions/types.ts";
import type { PromptMedia } from "./tools/media-file.ts";

/** Custom transcript entry for a client's message and what became of it; a waiting one holds its text. */
export const CLIENT_ADMISSION_ENTRY = "rpc_client_message_admission";

export const clientMessageIdentitySchema = z.object({
	clientMessageId: z.string().min(1).max(256).optional(),
	clientTurnId: z.string().min(1).max(256).optional(),
});

export type ClientMessageIdentity = Readonly<z.infer<typeof clientMessageIdentitySchema>>;

/** A host decision, never a JSON option or a default inferred from InputSource (senpi#7395). */
export const INPUT_SENDER = Symbol.for("senpi.inputSender");
export const TERMINAL_INPUT_TEXT = Symbol.for("senpi.terminalInputText");
export type InputSenderProof = "terminal" | "interactive_user" | "agent" | undefined;
export interface InputDecision {
	readonly [INPUT_SENDER]: InputSenderProof;
	readonly [TERMINAL_INPUT_TEXT]?: string;
}

/** Public SDK callers may omit the decision. Every internal writer must carry it, even when unknown. */
export type InputSurface = Partial<InputDecision>;

export function inputSenderOptions(sender: InputSenderProof, rawText?: string): InputSurface {
	if (sender === "terminal" && rawText !== undefined)
		return { [INPUT_SENDER]: sender, [TERMINAL_INPUT_TEXT]: rawText };
	return sender === undefined ? {} : { [INPUT_SENDER]: sender };
}

export function admittedInput<T extends InputSurface>(options: T): T & InputDecision {
	return { ...options, [INPUT_SENDER]: options[INPUT_SENDER] };
}

/** Keep the host decision on the submitted object, out of copies and wire data. */
export function markInputSurface<T extends object>(input: T, sender: InputSenderProof, rawText?: string): T {
	if (isPersonalInput(sender)) Object.defineProperty(input, INPUT_SENDER, { value: sender });
	if (sender === "terminal" && rawText !== undefined)
		Object.defineProperty(input, TERMINAL_INPUT_TEXT, { value: rawText });
	return input;
}

export function inputSurfaceOptions(input: object): InputSurface {
	const raw = TERMINAL_INPUT_TEXT in input ? input[TERMINAL_INPUT_TEXT] : undefined;
	return inputSenderOptions(inputSenderOfSurface(input), typeof raw === "string" ? raw : undefined);
}

/** Read only the symbol attached by a host, never an answer's self-reported resolvedBy. */
export function inputSenderOfSurface(value: object): InputSenderProof {
	if (!(INPUT_SENDER in value)) return undefined;
	const sender = value[INPUT_SENDER];
	return sender === "terminal" || sender === "interactive_user" || sender === "agent" ? sender : undefined;
}

export function isPersonalInput(sender: InputSenderProof): sender is "terminal" | "interactive_user" {
	return sender === "terminal" || sender === "interactive_user";
}

/** Absence of both fields means the original was not recorded. */
export interface RecordedInputText {
	readonly inputText?: string;
	readonly inputUnchanged?: true;
}

/** Only copy a recorded original alongside the user's attribution, including on replay. */
export function recordedInputText(
	sender: InputSenderProof,
	input?: RecordedInputText & { readonly inputAttribution?: InputAttribution },
): RecordedInputText {
	if (!isPersonalInput(sender) || input?.inputAttribution !== "user") return {};
	if (input.inputUnchanged === true) return { inputUnchanged: true };
	return typeof input.inputText === "string" ? { inputText: input.inputText } : {};
}

/** The admission decision survives a restart even when the original connection is gone. */
export interface PreparedInputOrigin extends RecordedInputText {
	readonly inputProof?: "terminal" | "interactive_user";
	readonly source?: InputSource;
	readonly inputAttribution?: InputAttribution;
}

/** Only waiting records serialize the proof. A legacy record without proof cannot confer it on replay. */
export function preparedInputText(
	sender: InputSenderProof,
	input: PreparedInputOrigin | undefined,
): PreparedInputOrigin {
	const fields = recordedInputText(sender, input);
	if (!isPersonalInput(sender) || (fields.inputText === undefined && !fields.inputUnchanged)) return {};
	return { inputProof: sender, ...fields };
}

export type PreparedClientInput = ClientMessageIdentity &
	PreparedInputOrigin & {
		readonly text: string;
		readonly images?: ImageContent[];
		readonly content?: PromptMedia[];
		readonly mode: "steer" | "followUp";
		readonly enqueueOrder: number;
	};

/** Copy only correlation metadata, never the rest of a prompt's options. */
export function clientMessageIdentity(value: ClientMessageIdentity = {}): ClientMessageIdentity {
	return {
		...(value.clientMessageId === undefined ? {} : { clientMessageId: value.clientMessageId }),
		...(value.clientTurnId === undefined ? {} : { clientTurnId: value.clientTurnId }),
	};
}

export function readClientMessageIdentity(value: unknown): ClientMessageIdentity {
	const parsed = clientMessageIdentitySchema.safeParse(value);
	return parsed.success ? clientMessageIdentity(parsed.data) : {};
}
