import { expect, test } from "bun:test";
import {
	type DialogAnswer,
	type SessionCapability,
	type SessionClient,
	SessionClientError,
	type SessionRecord,
	type SessionSnapshot,
} from "./session-client.ts";

test("a session client can report an unknown prompt outcome with its input identity", async () => {
	const snapshot = {
		state: {
			sessionId: "session",
			cwd: "/project",
			projectTrusted: false,
			effectiveProjectTrust: { trusted: false, basis: "untrusted" },
			lifecycle: {
				state: "running",
				seq: 1,
				epoch: 1,
				epochOrigin: "human",
				humanInputRevision: 1,
				selfSettleEligible: false,
				restoring: false,
				persisted: true,
				runPaused: false,
				since: "2026-01-01T00:00:00Z",
				role: "root",
				rootSessionId: "session",
			},
			paused: false,
			pausedNoticeCount: 0,
			holds: [],
			pendingModelSwitch: null,
			thinkingLevel: "off",
			fastMode: false,
			isStreaming: true,
			isCompacting: false,
			steeringMode: "all",
			followUpMode: "all",
			favoriteModels: [],
			scopedModels: [],
			steering: [],
			followUp: [],
			ordered: [],
			autoCompactionEnabled: true,
			messageCount: 0,
			pendingMessageCount: 0,
			usageTotals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, latestCacheHitRate: undefined },
			retryAttempt: 0,
			streamStartTimeoutMs: 0,
			isBashRunning: false,
		},
		entries: [],
		nextBefore: null,
		commands: [],
		marker: "boundary",
	} satisfies SessionSnapshot;
	const client: SessionClient = {
		kind: "socket",
		capabilities: new Set<SessionCapability>(["local_files"]),
		link: { get: () => "live", subscribe: () => () => undefined },
		attach: async () => snapshot,
		history: async () => ({ entries: [], nextBefore: null }),
		async prompt(_input, { id }) {
			throw new SessionClientError("outcome_unknown", "Prompt acknowledgement lost", { clientMessageId: id });
		},
		abort: async () => undefined,
		answer: async () => "applied" as const,
		async call() {
			throw new SessionClientError("capability_unsupported", "Command unavailable");
		},
		leave: async () => "detached" as const,
	};
	const usage = {
		input: 1,
		output: 2,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 3,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const records = [
		{ type: "resync", snapshot },
		{
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "lo" },
			usage,
			message: {
				role: "assistant",
				content: [{ type: "text", text: "Hello" }],
				api: "openai-responses",
				provider: "openai",
				model: "sample",
				usage,
				stopReason: "stop",
				timestamp: 0,
			},
		},
		{ type: "message_tool_arguments_reset", contentIndex: 0, rawArgumentPrefix: "", parsedThrough: 0 },
		{ type: "extension_ui_request", id: "dialog", method: "input", title: "Name" },
		{ type: "ui_request_settled", sessionId: "session", uiRequestId: "dialog", disposition: "answered" },
		{ type: "question_updated", id: "question", deadlineAtMs: 100, remainingMs: 50 },
		{
			type: "question_resolved",
			id: "question",
			requestId: "request",
			toolCallId: "tool",
			outcome: "cancelled",
			answers: {},
			unanswered: ["choice"],
		},
		{ type: "secret_input_settled", id: "secret", outcome: "cancelled" },
		{
			type: "session_status",
			sessionId: snapshot.state.sessionId,
			subscriptionId: "subscription",
			seq: 1,
			kind: "interactive",
			cwd: snapshot.state.cwd,
			archived: false,
			settled: false,
			status: "running",
			attachments: 1,
			pendingQueue: { steering: 0, followUp: 0 },
			lastChange: { at: snapshot.state.lifecycle.since, cause: "prompt", by: "client" },
		},
	] satisfies SessionRecord[];
	const answers = [
		{ value: "name" },
		{ value: "sample", secret: true },
		{ confirmed: false },
		{ cancelled: true },
		{ answers: { choice: { selected: ["first"] } }, comment: "Use the first option" },
	] satisfies DialogAnswer[];
	void records;
	void answers;

	await expect(client.prompt({ text: "Continue" }, { id: "input", whenBusy: "followUp" })).rejects.toMatchObject({
		name: "SessionClientError",
		code: "outcome_unknown",
		message: "Prompt acknowledgement lost",
		details: { clientMessageId: "input" },
	});
});
