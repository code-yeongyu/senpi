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

/** Compare before masking. Absence of both fields means the original was not recorded. */
export interface RecordedInputText {
	readonly inputText?: string;
	readonly inputUnchanged?: true;
}

/** Only copy a recorded original alongside the user's attribution, including on replay. */
export function recordedInputText(
	input?: RecordedInputText & { readonly inputAttribution?: InputAttribution },
): RecordedInputText {
	if (input?.inputAttribution !== "user") return {};
	if (input.inputUnchanged === true) return { inputUnchanged: true };
	return typeof input.inputText === "string" ? { inputText: input.inputText } : {};
}

/** The admission decision survives a restart even when the original connection is gone. */
export interface PreparedInputOrigin extends RecordedInputText {
	readonly source?: InputSource;
	readonly inputAttribution?: InputAttribution;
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
