import type { AssistantMessage, AssistantProgress, ImageContent } from "@earendil-works/pi-ai";
import type { SessionEntry } from "../../core/session-manager.ts";
import type { PromptMedia } from "../../core/tools/media-file.ts";
import type { JsonAgentSessionEvent } from "../json-event.ts";
import type {
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcQuestionResolvedEvent,
	RpcQuestionUpdatedEvent,
	RpcResponse,
	RpcSecretInputSettledEvent,
	RpcSessionState,
	RpcSessionStatusEvent,
	RpcSlashCommand,
	RpcUiRequestEvent,
} from "../rpc/rpc-types.ts";

export type Watchable<T> = {
	get(): T;
	/** Returns a function that unsubscribes this listener. */
	subscribe(listener: (value: T) => void): () => void;
};

export type SessionCapability =
	| "owns_session"
	| "rich_extension_ui"
	| "local_files"
	| "switch_session"
	| "device_settings";

export type SessionLinkState = "connecting" | "live" | "resyncing" | "closed";

export interface SessionSnapshot {
	readonly state: RpcSessionState;
	readonly entries: readonly SessionEntry[];
	/** An in-flight assistant is not a persisted entry. Install it before rendering live deltas. */
	readonly streamingMessage?: AssistantMessage;
	readonly nextBefore: string | null;
	readonly commands: readonly RpcSlashCommand[];
	/** An older endpoint can serve the session even when command discovery fails. */
	readonly commandsError?: SessionClientError;
	readonly marker: string;
}

export type SessionRecord = (
	| Exclude<JsonAgentSessionEvent, { type: "message_update" }>
	| (Extract<JsonAgentSessionEvent, { type: "message_update" }> & { readonly message: AssistantMessage | null })
	| Extract<AssistantProgress, { type: "message_tool_arguments_reset" }>
	| RpcExtensionUIRequest
	| RpcUiRequestEvent
	| RpcSessionStatusEvent
	| RpcQuestionResolvedEvent
	| RpcQuestionUpdatedEvent
	| RpcSecretInputSettledEvent
	| { readonly type: "resync"; readonly snapshot: SessionSnapshot }
) & { readonly sessionId?: string; readonly entryId?: string };

export type SessionCommandName = RpcCommand["type"];
export type SessionCommandArgs<K extends SessionCommandName> = Omit<Extract<RpcCommand, { type: K }>, "type" | "id">;

type SuccessData<K, R> = R extends { success: true; command: infer C }
	? K extends C
		? "data" extends keyof R
			? R["data"]
			: never
		: never
	: never;

export type SessionCommandResult<K extends SessionCommandName> = [SuccessData<K, RpcResponse>] extends [never]
	? unknown
	: SuccessData<K, RpcResponse>;

export interface UserInput {
	readonly text: string;
	readonly content?: PromptMedia[];
	readonly images?: ImageContent[];
}

export interface PromptReceipt {
	/** A handled command has finished. A held input still awaits admission. */
	readonly disposition: "started" | "queued" | "held" | "handled";
	readonly clientMessageId: string;
	readonly replayed?: boolean;
	readonly duplicate?: boolean;
}

export interface HistoryPage {
	readonly entries: readonly SessionEntry[];
	readonly nextBefore: string | null;
}

type AnswerPayload<T> = T extends RpcExtensionUIResponse
	? Omit<T, "type" | "id" | "uiRequestId" | "answerId" | "answerKey">
	: never;

export type DialogAnswer = AnswerPayload<RpcExtensionUIResponse>;

export type SessionClientErrorCode =
	| "capability_unsupported"
	| "outcome_unknown"
	| "attachment_refused"
	| "refused"
	| "not_attached"
	| "link_closed";

export class SessionClientError extends Error {
	readonly code: SessionClientErrorCode;
	readonly details?: unknown;

	constructor(code: SessionClientErrorCode, message: string, details?: unknown) {
		super(message);
		this.name = "SessionClientError";
		this.code = code;
		this.details = details;
	}
}

export interface SessionClient {
	readonly kind: "local" | "socket";
	readonly capabilities: ReadonlySet<SessionCapability>;
	readonly link: Watchable<SessionLinkState>;

	/**
	 * Subscribe before taking the snapshot. After attach resolves, deliver only records past
	 * its marker, once each in session order. On reconnect, deliver a resync snapshot first.
	 */
	attach(listener: (record: SessionRecord) => void): Promise<SessionSnapshot>;
	history(before: string, limit: number): Promise<HistoryPage>;

	/** Apply a prompt only once for the same id. */
	prompt(input: UserInput, options: { id: string; whenBusy: "steer" | "followUp" }): Promise<PromptReceipt>;
	abort(options: { id: string; intent: "stop" | "interrupt" }): Promise<void>;
	/** Only the first answer to a request is applied. */
	answer(requestId: string, answer: DialogAnswer, options: { id: string }): Promise<"applied" | "already_settled">;
	call<K extends SessionCommandName>(name: K, args: SessionCommandArgs<K>): Promise<SessionCommandResult<K>>;

	/** A local client ends the session; a socket client only detaches. */
	leave(): Promise<"session_ended" | "detached">;
}
