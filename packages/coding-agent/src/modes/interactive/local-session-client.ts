import type { AgentSession } from "../../core/agent-session.ts";
import { getSnapshot } from "../rpc/get-snapshot.ts";
import { buildRpcCommandsForSession } from "../rpc/rpc-command-surface.ts";
import { withoutRepeatedMessage } from "../rpc/session-event-writer-compaction.ts";
import { subscribeSessionRecords } from "../rpc/session-record-stream.ts";
import { causeOfRecord, deriveSessionStatus } from "../rpc/session-status.ts";
import { sessionRuntimeView } from "../rpc/session-status-source.ts";
import { type SessionWorktree, sessionWorktrees } from "../rpc/session-worktree.ts";
import { LocalSessionCommands, type LocalSessionOptions } from "./local-session-commands.ts";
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
import { terminalState } from "./terminal-session-state.ts";

type Listener = (record: SessionRecord) => void;

// subscribeSessionRecords projects the same events for the socket writer and the
// terminal. It retains the accumulated assistant message, unlike JSON stdout.
function sessionEvent(value: object): value is SessionRecord {
	return "type" in value && typeof value.type === "string";
}

export class LocalSessionClient implements SessionClient {
	readonly kind = "local";
	readonly capabilities: ReadonlySet<SessionCapability> = new Set<SessionCapability>([
		"owns_session",
		"rich_extension_ui",
		"local_files",
		"switch_session",
		"device_settings",
	]);
	private readonly session: AgentSession;
	private readonly options: LocalSessionOptions;
	private readonly commands: LocalSessionCommands;
	private readonly observers = new Set<(state: SessionLinkState) => void>();
	private closed = false;
	private unsubscribe?: () => void;
	private emit?: Listener;
	private sequence = 0;
	/** The checkout as it was at attach, like the one a socket subscription reports. */
	private checkout?: { readonly cwd: string; readonly fields: SessionWorktree };
	private leaving?: Promise<void>;
	readonly link: Watchable<SessionLinkState> = {
		get: () => (this.closed ? "closed" : "live"),
		subscribe: (listener) => {
			this.observers.add(listener);
			return () => this.observers.delete(listener);
		},
	};

	constructor(options: LocalSessionOptions) {
		this.options = options;
		this.session = options.session;
		this.commands = new LocalSessionCommands(options, (record) => {
			if (this.emit) this.publish(record, this.emit);
		});
		this.session.onDispose(() => this.close());
	}

	private close(): void {
		if (this.closed) return;
		this.closed = true;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.emit = undefined;
		for (const observer of this.observers) observer("closed");
		this.observers.clear();
	}

	private requireLive(): void {
		if (this.closed) throw new SessionClientError("link_closed", "The session has ended");
	}

	private publish(value: object, emit: Listener): void {
		const record = withoutRepeatedMessage(value);
		if (!sessionEvent(record)) throw new TypeError("Expected a session record");
		const { sessionId } = this.session;
		emit({ ...record, sessionId });
		const cause = causeOfRecord(record);
		if (!cause) return;
		const runtime = sessionRuntimeView(this.session, this.options.questions?.pendingQuestionIds().length);
		const { context, ...status } = deriveSessionStatus(
			terminalState(this.session).entryView(),
			runtime,
			{ pendingQuestions: undefined },
			undefined,
			cause,
		);
		emit({
			...status,
			...(this.checkout?.cwd === status.cwd ? this.checkout.fields : {}),
			type: "session_status",
			sessionId,
			subscriptionId: "local",
			seq: ++this.sequence,
			lastChange: { at: new Date().toISOString(), cause, by: "agent" },
		});
	}

	async attach(listener: Listener): Promise<SessionSnapshot> {
		this.requireLive();
		if (this.unsubscribe) throw new SessionClientError("refused", "Already attached");
		// History can yield. getSnapshot marks the cut synchronously with its state
		// capture, not when its promise resolves. Only queue events after that cut.
		const pending: SessionRecord[] = [];
		let streamingMessage: SessionSnapshot["streamingMessage"];
		let marked = false;
		let live = false;
		const emit: Listener = (record) => {
			if (live) listener(record);
			else pending.push(record);
		};
		const stop = subscribeSessionRecords(this.session, (value) => {
			if (marked) this.publish(value, emit);
		});
		this.unsubscribe = stop;
		this.emit = emit;
		try {
			const cwd = this.session.sessionManager.getCwd();
			this.checkout = { cwd, fields: (await sessionWorktrees([cwd])).get(cwd) ?? {} };
			this.requireLive();
			const snapshot = await getSnapshot(
				this.session,
				{},
				{
					enqueue: () => {
						// Freeze the partial at the same cut as history, before another delta can mutate it.
						const active = this.session.agent.state.streamingMessage;
						if (active?.role === "assistant") streamingMessage = structuredClone(active);
						marked = true;
					},
				},
			);
			this.requireLive();
			if ("error" in snapshot) throw new SessionClientError("refused", snapshot.error);
			const { state, entries, next_before, markerId } = snapshot.data;
			const commands = buildRpcCommandsForSession(this.session);
			// The caller's await installs the snapshot before the first record.
			queueMicrotask(() =>
				queueMicrotask(() => {
					for (const record of pending) {
						if (this.closed) return;
						listener(record);
					}
					pending.length = 0;
					live = true;
				}),
			);
			return { state, entries, nextBefore: next_before, commands, marker: markerId, streamingMessage };
		} catch (error) {
			stop();
			this.unsubscribe = undefined;
			this.emit = undefined;
			throw error;
		}
	}

	async call<K extends SessionCommandName>(name: K, args: SessionCommandArgs<K>): Promise<SessionCommandResult<K>> {
		this.requireLive();
		return this.commands.call(name, args);
	}

	async history(before: string, limit: number): Promise<HistoryPage> {
		const page = await this.call("get_entries", { before, tail: limit });
		return { entries: page.entries, nextBefore: page.next_before ?? null };
	}

	async prompt(input: UserInput, options: { id: string; whenBusy: "steer" | "followUp" }): Promise<PromptReceipt> {
		const data = await this.call("prompt", {
			message: input.text,
			clientMessageId: options.id,
			streamingBehavior: options.whenBusy,
			...(input.images?.length && { images: input.images }),
			...(input.content?.length && { content: input.content }),
		});
		if (!data?.disposition) throw new SessionClientError("outcome_unknown", "Missing admission receipt");
		return {
			disposition: data.disposition,
			clientMessageId: data.clientMessageId ?? options.id,
			...("duplicate" in data && data.duplicate ? { duplicate: true } : {}),
			...("replayed" in data && data.replayed ? { replayed: true } : {}),
		};
	}

	async abort(options: { id: string; intent: "stop" | "interrupt" }): Promise<void> {
		await this.call("abort", { intent: options.intent === "stop" ? "stop" : "abort", effectId: options.id });
	}

	async answer(
		requestId: string,
		answer: DialogAnswer,
		options: { id: string },
	): Promise<"applied" | "already_settled"> {
		this.requireLive();
		return this.commands.answer(requestId, answer, options.id);
	}

	async leave(): Promise<"session_ended"> {
		if (!this.closed) {
			this.close();
			this.session.dispose();
			this.leaving = this.session.whenToolChildClosed();
		}
		await this.leaving;
		return "session_ended";
	}
}
