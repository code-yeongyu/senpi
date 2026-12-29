import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { TelemetryConsent } from "../../core/telemetry-consent.ts";
import { REQUEST_DEADLINE_MS } from "../rpc/rpc-request-deadline.ts";
import type { RpcCommand, RpcExtensionUIResponse, RpcSnapshotMarker } from "../rpc/rpc-types.ts";
import { AnswerRefusedError, AttachClient, type AttachRecord, AttachRequestTimeoutError } from "./attach-client.ts";
import {
	type DialogAnswer,
	type HistoryPage,
	type PromptReceipt,
	type SessionCapability,
	type SessionClient,
	SessionClientError,
	type SessionCommandArgs,
	type SessionCommandName,
	type SessionCommandResult,
	type SessionLinkState,
	type SessionRecord,
	type SessionSnapshot,
	type UserInput,
	type Watchable,
} from "./session-client.ts";

interface SocketSessionClientOptions {
	readonly address: string;
	readonly ref: string;
	readonly width?: number;
	readonly capabilities?: ReadonlySet<SessionCapability>;
	readonly telemetryConsent?: TelemetryConsent;
	readonly answerDeadlineMs?: number;
	readonly requestDeadlineMs?: number;
}

type StreamRecord = AttachRecord | RpcSnapshotMarker;
type Listener = (record: SessionRecord) => void;
type SocketRequest = (RpcCommand & { observe?: boolean }) | (RpcExtensionUIResponse & { sessionId: string });

function accumulate(active: AssistantMessage | null, update: Extract<AttachRecord, { type: "message_update" }>) {
	if (update.message) return update.message;
	if (!active) return null;
	// Keep earlier records stable even when a whole batch is delivered in one turn.
	const content = active.content.slice();
	const event = update.assistantMessageEvent;
	switch (event.type) {
		case "text_start":
			content[event.contentIndex] = { type: "text", text: "" };
			break;
		case "thinking_start":
			content[event.contentIndex] = { type: "thinking", thinking: "" };
			break;
		case "text_delta": {
			const part = content[event.contentIndex];
			content[event.contentIndex] =
				part?.type === "text" ? { ...part, text: part.text + event.delta } : { type: "text", text: event.delta };
			break;
		}
		case "thinking_delta": {
			const part = content[event.contentIndex];
			content[event.contentIndex] =
				part?.type === "thinking"
					? { ...part, thinking: part.thinking + event.delta }
					: { type: "thinking", thinking: event.delta };
			break;
		}
		case "toolcall_start":
			content[event.contentIndex] = { type: "toolCall", id: event.id, name: event.toolName, arguments: {} };
			break;
		case "toolcall_end":
			content[event.contentIndex] = event.toolCall;
			break;
	}
	return { ...active, content, usage: update.usage };
}

export class SocketSessionClient implements SessionClient {
	readonly kind = "socket";
	readonly capabilities: ReadonlySet<SessionCapability>;
	private readonly options: SocketSessionClientOptions;
	private readonly client: AttachClient;
	private sessionId?: string;
	private state: SessionLinkState = "closed";
	private readonly observers = new Set<(state: SessionLinkState) => void>();
	readonly link: Watchable<SessionLinkState> = {
		get: () => this.state,
		subscribe: (listener) => {
			this.observers.add(listener);
			return () => this.observers.delete(listener);
		},
	};
	private readonly buffer: StreamRecord[] = [];
	private marker?: { id: string; resolve: () => void; reject: (error: Error) => void };
	private listener?: Listener;
	private active: AssistantMessage | null = null;

	constructor(options: SocketSessionClientOptions) {
		this.options = options;
		this.capabilities = options.capabilities ?? new Set<SessionCapability>(["local_files", "device_settings"]);
		this.client = new AttachClient(
			(record) => this.receive(record),
			() => this.close(),
			{ answerDeadlineMs: options.answerDeadlineMs },
		);
	}

	private notify(state: SessionLinkState): void {
		if (this.state === state) return;
		this.state = state;
		for (const observer of this.observers) observer(state);
	}

	private close(): void {
		this.client.close();
		this.marker?.reject(new SessionClientError("link_closed", "Disconnected while awaiting snapshot marker"));
		this.sessionId = undefined;
		this.listener = undefined;
		this.active = null;
		this.buffer.length = 0;
		this.notify("closed");
	}

	private receive(record: StreamRecord): void {
		if (!this.sessionId || (record.sessionId && record.sessionId !== this.sessionId)) return;
		if (record.type === "snapshot_marker" && this.marker?.id === record.markerId) {
			this.buffer.length = 0;
			this.marker.resolve();
			this.marker = undefined;
			return;
		}
		if (!this.listener) {
			this.buffer.push(record);
			return;
		}
		if (record.type === "snapshot_marker") return;
		if (record.type === "message_start") this.active = record.message.role === "assistant" ? record.message : null;
		if (record.type === "message_end") this.active = null;
		if (record.type === "message_update") {
			this.active = accumulate(this.active, record);
			this.listener({ ...record, message: this.active });
		} else {
			this.listener(record);
		}
	}

	private async waitForMarker(id: string): Promise<void> {
		const index = this.buffer.findIndex((record) => record.type === "snapshot_marker" && record.markerId === id);
		if (index !== -1) {
			this.buffer.splice(0, index + 1);
			return;
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		this.marker = { id, resolve, reject };
		const timer = setTimeout(
			() => reject(new SessionClientError("outcome_unknown", "Snapshot marker not received")),
			this.options.requestDeadlineMs ?? REQUEST_DEADLINE_MS,
		);
		try {
			await promise;
		} finally {
			clearTimeout(timer);
			this.marker = undefined;
		}
	}

	attach(listener: Listener): Promise<SessionSnapshot> {
		this.notify("connecting");
		const ready = this.handshake().catch((error: unknown) => {
			this.close();
			if (error instanceof SessionClientError) throw error;
			throw new SessionClientError("refused", error instanceof Error ? error.message : String(error));
		});
		// Queue the drain behind the caller's await continuation, keeping the buffer open until then.
		ready.then(
			() =>
				queueMicrotask(() => {
					if (this.state !== "live") return;
					this.listener = listener;
					for (const record of this.buffer) this.receive(record);
					this.buffer.length = 0;
				}),
			() => undefined,
		);
		return ready;
	}

	private async handshake(): Promise<SessionSnapshot> {
		const { address, ref, width, telemetryConsent } = this.options;
		const path = address.startsWith("unix://") ? address.slice(7) : address;
		if (!path || path.includes("://") || /^\\\\\.\\pipe\\/i.test(path))
			throw new SessionClientError("refused", "Expected a local socket path");
		await this.client.connect(path);
		await this.request({
			type: "set_client_info",
			width: width ?? 80,
			capabilities: ["interactive_user", "question", "grant_select", "secret_input_v1"],
		});
		const listing = await this.request({ type: "list_sessions", observe: true });
		if (listing.command !== "list_sessions") throw new SessionClientError("refused", "Expected a session listing");
		const { sessions } = listing.data;
		const exact = sessions.filter((r) => r.sessionId === ref || r.durableSessionId === ref || r.sessionPath === ref);
		const matches = exact.length ? exact : sessions.filter((r) => r.durableSessionId?.startsWith(ref));
		const row = matches.length === 1 ? matches[0] : undefined;
		if (!row?.sessionId)
			throw new SessionClientError(
				"refused",
				matches.length > 1 ? "Ambiguous session reference" : "No live session matches the reference",
			);
		if (row.retain_on_disconnect !== true)
			throw new SessionClientError("attachment_refused", `Session ${ref} is not retained on disconnect`);
		const { sessionId } = row;
		await this.request({
			type: "attach_session",
			sessionId,
			// A terminal control endpoint uses its session id as both the handle and the durable identity.
			durableSessionId: row.durableSessionId ?? sessionId,
			...(telemetryConsent !== undefined ? { telemetry: { consent: telemetryConsent } } : {}),
		});
		this.sessionId = sessionId;
		await this.request({ type: "subscribe_sessions", sessions: { ids: [sessionId] }, mirror: "all", dialogs: true });
		const snapshot = await this.call("get_snapshot", { observe: true });
		await this.waitForMarker(snapshot.markerId);
		const commands = await this.call("get_commands", {}).then(
			(data) => data.commands,
			() => [],
		);
		if (!this.sessionId) throw new SessionClientError("link_closed", "Disconnected during attach");
		this.notify("live");
		return {
			state: snapshot.state,
			entries: snapshot.entries,
			nextBefore: snapshot.next_before,
			commands,
			marker: snapshot.markerId,
		};
	}

	private async request(command: SocketRequest) {
		const deadlineMs =
			command.type === "extension_ui_response"
				? (this.options.answerDeadlineMs ?? this.options.requestDeadlineMs)
				: this.options.requestDeadlineMs;
		try {
			// AttachClient correlates JSONL frames, but its declared input only covers RpcCommand.
			return await this.client.request(command as RpcCommand, { deadlineMs });
		} catch (error) {
			const text = error instanceof Error ? error.message : String(error);
			if (error instanceof AnswerRefusedError) throw new SessionClientError("refused", error.code);
			if (error instanceof AttachRequestTimeoutError || this.state === "closed") {
				if (command.type === "prompt")
					throw new SessionClientError("outcome_unknown", "Prompt acknowledgement not received", {
						clientMessageId: command.clientMessageId,
					});
				throw new SessionClientError("outcome_unknown", text);
			}
			throw new SessionClientError("refused", text);
		}
	}

	async call<K extends SessionCommandName>(name: K, args: SessionCommandArgs<K>): Promise<SessionCommandResult<K>> {
		const response = await this.request({ type: name, sessionId: this.sessionId, ...args } as RpcCommand);
		return ("data" in response ? response.data : undefined) as SessionCommandResult<K>;
	}

	async history(before: string, limit: number): Promise<HistoryPage> {
		const result = await this.request({
			type: "get_entries",
			sessionId: this.sessionId,
			tail: limit,
			before,
			observe: true,
		});
		if (result.command !== "get_entries") throw new SessionClientError("refused", "Expected session history");
		return { entries: result.data.entries, nextBefore: result.data.next_before ?? null };
	}

	async prompt(input: UserInput, options: { id: string; whenBusy: "steer" | "followUp" }): Promise<PromptReceipt> {
		const data = await this.call("prompt", {
			message: input.text,
			...(input.content?.length ? { content: input.content } : {}),
			...(input.images?.length ? { images: [...input.images] } : {}),
			streamingBehavior: options.whenBusy,
			clientMessageId: options.id,
		});
		if (!data?.disposition)
			throw new SessionClientError("outcome_unknown", "Prompt acknowledgement not received", {
				clientMessageId: options.id,
			});
		return {
			disposition: data.disposition === "handled" ? "held" : data.disposition,
			clientMessageId: data.clientMessageId ?? options.id,
			...("replayed" in data && data.replayed ? { replayed: true } : {}),
			...("duplicate" in data && data.duplicate ? { duplicate: true } : {}),
		};
	}

	/**
	 * Resolves on acknowledgement, not when the session becomes idle. A disconnect or
	 * missed deadline rejects with SessionClientError("outcome_unknown"); a late reply
	 * cannot settle the call again. Use the same effect id to check what happened.
	 */
	async abort(options: { id: string; intent: "stop" | "interrupt" }): Promise<void> {
		await this.call("abort", { intent: options.intent === "interrupt" ? "abort" : "stop", effectId: options.id });
	}

	async answer(
		requestId: string,
		answer: DialogAnswer,
		options: { id: string },
	): Promise<"applied" | "already_settled"> {
		if (!this.sessionId) throw new SessionClientError("not_attached", "Not attached");
		try {
			const response = await this.request({
				...answer,
				type: "extension_ui_response",
				// request() replaces id with its correlation UUID. The dialog keeps its own identity.
				id: requestId,
				uiRequestId: requestId,
				sessionId: this.sessionId,
				answerId: options.id,
			});
			const disposition = "disposition" in response ? response.disposition : undefined;
			return disposition === "already_answered" || disposition === "unknown" ? "already_settled" : "applied";
		} catch (error) {
			if (
				error instanceof SessionClientError &&
				error.code === "refused" &&
				(error.message === "already_answered" ||
					error.message === "question_already_resolved" ||
					error.message === "unknown_extension_ui_request" ||
					error.message === "unknown_request")
			)
				return "already_settled";
			throw error;
		}
	}

	async leave(): Promise<"detached"> {
		try {
			if (this.sessionId) await this.request({ type: "release_attachment", sessionId: this.sessionId });
		} finally {
			this.close();
		}
		return "detached";
	}
}
