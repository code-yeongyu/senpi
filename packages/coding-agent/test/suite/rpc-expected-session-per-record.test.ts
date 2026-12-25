import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createRpcConnectionHandler } from "../../src/modes/rpc/connection-handler.ts";
import { serializeJsonLine } from "../../src/modes/rpc/jsonl.ts";
import type { RpcCommand } from "../../src/modes/rpc/rpc-types.ts";
import type { RpcSessionEntry } from "../../src/modes/rpc/session-registry-types.ts";
import { unloadSession } from "../../src/modes/rpc/session-unload.ts";
import { createHarness } from "./harness.ts";
import { makeHarness, makeSink } from "./rpc-connection-harness.ts";
import {
	answer,
	type Cleanups,
	fakePredecessor,
	successorWithPredecessorClaim,
} from "./rpc-predecessor-route-support.ts";
import { startWorkerHost } from "./rpc-worker-host-support.ts";

const cleanups: Cleanups = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// A routing id keeps working after its session is replaced, so a caller that attached to the first session has to be
// able to say, on every record, which session it means.
const RECORDS: ReadonlyArray<Readonly<Record<string, unknown>> & { readonly type: string }> = [
	{ type: "prompt", message: "for the first session" },
	{ type: "steer", message: "for the first session" },
	{ type: "follow_up", message: "for the first session" },
	{ type: "append_user_message", content: "for the first session" },
	{ type: "abort" },
	{ type: "bash", command: "touch ran-in-the-wrong-session" },
	{ type: "set_session_name", name: "for the first session" },
	{ type: "set_permission_preset", permissionPreset: "read-only" },
	{ type: "set_model", scope: "session", provider: "p", modelId: "m" },
	{ type: "new_session" },
	{ type: "extension_ui_response", uiRequestId: "dialog", value: "an answer" },
	{ type: "extension_ui_response", uiRequestId: "dialog", secret: true, value: "an answer" },
	{ type: "extension_ui_progress", comment: "a draft" },
	{ type: "host_response", data: {} },
	{ type: "set_session_context", patch: { label: "for the first session" } },
	{ type: "release_attachment" },
	{ type: "release_session", reason: "takeover" },
	{ type: "unload_session" },
	{ type: "close_session" },
	{ type: "get_state" },
];

it.each(["in-process", "worker"] as const)(
	"refuses every record that expects a session its routing id no longer holds on a %s host",
	async (sessionRuntime) => {
		const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
		try {
			const caller = await host.connect();
			const protocol = await caller.request({ type: "get_protocol_info" });
			expect(protocol.data?.capabilities).toContain("expected_durable_session_v1");
			const opened = await caller.request({ type: "open_session", cwd: host.cwd, permissionPreset: "full-access" });
			const sessionId = opened.data?.sessionId;
			const first = opened.data?.state?.sessionId;
			// What the refused records would have changed; the rest of the state carries clocks.
			const state = async () => {
				const { data } = await caller.request({ type: "get_state", sessionId });
				const { sessionId: durable, sessionName, messageCount, pendingMessageCount, permissionPreset } = data ?? {};
				return { sessionId: durable, sessionName, messageCount, pendingMessageCount, permissionPreset };
			};

			expect(
				await caller.request({
					type: "set_session_name",
					name: "first",
					sessionId,
					expectedDurableSessionId: first,
				}),
			).toMatchObject({ success: true });
			expect(
				await caller.request({ type: "new_session", sessionId, expectedDurableSessionId: first }),
			).toMatchObject({ success: true });
			const second = await state();
			expect(second.sessionId).not.toBe(first);

			for (const record of RECORDS) {
				const answer = await caller.request({ ...record, sessionId, expectedDurableSessionId: first });
				expect([record.type, answer]).toMatchObject([
					record.type,
					{ success: false, command: record.type, errorCode: "session_identity_mismatch" },
				]);
				expect(JSON.stringify(answer)).not.toContain(String(second.sessionId));
			}
			expect(await state()).toEqual(second);

			for (const expected of ["", 7, null])
				expect(
					await caller.request({ type: "abort", sessionId, expectedDurableSessionId: expected }),
				).toMatchObject({ success: false, errorCode: "session_identity_mismatch" });
			for (const record of [{ type: "list_sessions" }, { type: "park_session", cwd: host.cwd }])
				expect(await caller.request({ ...record, expectedDurableSessionId: first })).toMatchObject({
					success: false,
					errorCode: "session_identity_mismatch",
				});
			expect(
				await caller.request({ type: "close_session", sessionId, expectedDurableSessionId: second.sessionId }),
			).toMatchObject({ success: true });
		} finally {
			await host.dispose();
		}
	},
);

it.each(["in-process", "worker"] as const)(
	"lets only one of two replacements that name the same session run on a %s host",
	async (sessionRuntime) => {
		const host = await startWorkerHost(undefined, { socket: true, sessionRuntime });
		try {
			const caller = await host.connect();
			const opened = await caller.request({ type: "open_session", cwd: host.cwd });
			const sessionId = opened.data?.sessionId;
			const first = opened.data?.state?.sessionId;
			// Either may reach the session first; the other one then names a session that is being replaced.
			const replace = { type: "new_session", sessionId, expectedDurableSessionId: first };
			const answers = await Promise.all([caller.request(replace), caller.request(replace)]);
			expect(answers.filter((answer) => answer.success)).toHaveLength(1);
			expect(answers.find((answer) => !answer.success)).toMatchObject({ errorCode: "session_identity_mismatch" });
			const { data } = await caller.request({ type: "get_state", sessionId });
			const replacements = caller.records.filter((record) => record.type === "session_replaced");
			expect(replacements).toMatchObject([{ replacedSessionId: first, durableSessionId: data?.sessionId }]);
		} finally {
			await host.dispose();
		}
	},
);

it.skipIf(process.platform === "win32").each([
	{
		predecessor: "that checks it",
		capabilities: ["expected_durable_session_v1"],
		forwarded: ["plain", "expecting"],
	},
	{ predecessor: "too old to check it", capabilities: [], forwarded: ["plain"] },
])("passes the expectation on only to a predecessor $predecessor", async ({ capabilities, forwarded }) => {
	const received: unknown[] = [];
	const host = await successorWithPredecessorClaim(cleanups);
	await host.predecessorHolds();
	await fakePredecessor(
		cleanups,
		host,
		{
			list_sessions: (stream, request) => answer(stream, request, { sessions: [] }),
			open_session: (stream, request) => answer(stream, request, { sessionId: "upstream-1" }),
			prompt: (stream, request) => {
				received.push(request.message);
				answer(stream, request, {});
			},
		},
		capabilities,
	);
	const opened = await host.send({ type: "open_session", id: "open", sessionPath: host.heldPath });
	const { sessionId } = (opened as { data: { sessionId: string } }).data;

	expect(await host.send({ type: "prompt", id: "a", sessionId, message: "plain" })).toMatchObject({ success: true });
	const expecting = await host.send({
		type: "prompt",
		id: "b",
		sessionId,
		message: "expecting",
		expectedDurableSessionId: "durable-1",
	});

	expect(received).toEqual(forwarded);
	expect(expecting).toMatchObject(
		forwarded.includes("expecting")
			? { success: true }
			: {
					success: false,
					errorCode: "session_identity_mismatch",
					errorData: { reason: "predecessor_cannot_check" },
				},
	);
});

// The router can let a record pass just before the session changes, so the session's own handler compares again.
it("compares again in the session's own handler", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rpc-expected-session-"));
	const harness = makeHarness(dir);
	const { sink, waitFor } = makeSink();
	const handler = createRpcConnectionHandler(harness.runtimeHost, sink);
	const { session } = harness.runtimeHost;
	const rename = async (id: string, expectedDurableSessionId: string) => {
		const answer = waitFor((message) => message.id === id);
		await handler.handleInputLine(
			JSON.stringify({ id, type: "set_session_name", name: id, expectedDurableSessionId }),
		);
		return answer;
	};
	try {
		expect(await rename("right", session.sessionId)).toMatchObject({ success: true });
		expect(await rename("wrong", "another-session")).toMatchObject({
			success: false,
			errorCode: "session_identity_mismatch",
		});
		expect(session.sessionName).toBe("right");

		// The prompt passes the first comparison, and the session changes while its leaf is read.
		const { sessionManager, sessionId } = session;
		const leaf = sessionManager.appendMessage({ role: "user", content: "earlier", timestamp: 1 });
		vi.spyOn(sessionManager, "getLeafId").mockImplementation(() => {
			vi.spyOn(sessionManager, "getSessionId").mockReturnValue("the-next-session");
			return leaf;
		});
		const prompted = vi.spyOn(session, "prompt");
		const answer = waitFor((message) => message.id === "waited");
		await handler.handleInputLine(
			JSON.stringify({
				id: "waited",
				type: "prompt",
				message: "hello",
				expectedLeafId: leaf,
				expectedDurableSessionId: sessionId,
			}),
		);
		expect(await answer).toMatchObject({ success: false, errorCode: "session_identity_mismatch" });
		expect(prompted).not.toHaveBeenCalled();
	} finally {
		vi.restoreAllMocks();
		await handler.dispose();
		harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	}
});

// The switch stays held until the client's record is in, so the record always meets a running replacement.
const HELD_REPLACEMENT = `export default function (pi) {
	let held;
	pi.on("session_before_switch", (_event, ctx) => {
		if (held) return;
		held = Promise.withResolvers();
		ctx.ui.notify("held");
		return held.promise;
	});
	pi.registerCommand("replace", { description: "Replace the session", handler: (_args, ctx) => ctx.newSession() });
	pi.registerCommand("release", { description: "Let the replacement go on", handler: () => held.resolve() });
}`;

it.each(["in-process", "worker"] as const)(
	"refuses a replacement that names the session an extension is replacing on a %s host",
	async (sessionRuntime) => {
		const host = await startWorkerHost(HELD_REPLACEMENT, { socket: true, sessionRuntime });
		try {
			const caller = await host.connect();
			const opened = await caller.request({ type: "open_session", cwd: host.cwd });
			const sessionId = opened.data?.sessionId;
			const first = opened.data?.state?.sessionId;
			const held = caller.wait((record) => record.message === "held");
			const byExtension = caller.request({ type: "prompt", message: "/replace", sessionId });
			await held;
			const byClient = caller.request({ type: "new_session", sessionId, expectedDurableSessionId: first });
			await caller.request({ type: "get_state", sessionId });
			await caller.request({ type: "prompt", message: "/release", sessionId });

			expect(await byClient).toMatchObject({ success: false, errorCode: "session_identity_mismatch" });
			await byExtension;
			const { data } = await caller.request({ type: "get_state", sessionId });
			const replacements = caller.records.filter((record) => record.type === "session_replaced");
			expect(replacements).toMatchObject([{ replacedSessionId: first, durableSessionId: data?.sessionId }]);
		} finally {
			await host.dispose();
		}
	},
);

it.skipIf(process.platform === "win32")("passes on a predecessor's refusal of a dialog answer", async () => {
	const host = await successorWithPredecessorClaim(cleanups);
	await host.predecessorHolds();
	await fakePredecessor(
		cleanups,
		host,
		{
			list_sessions: (stream, request) => answer(stream, request, { sessions: [] }),
			open_session: (stream, request) => answer(stream, request, { sessionId: "upstream-1" }),
			extension_ui_response: (stream, { id, type, sessionId }) =>
				stream.write(
					serializeJsonLine({
						type: "response",
						id,
						command: type,
						success: false,
						errorCode: "session_identity_mismatch",
						sessionId,
					}),
				),
		},
		["expected_durable_session_v1"],
	);
	const opened = await host.send({ type: "open_session", id: "open", sessionPath: host.heldPath });
	const { sessionId } = (opened as { data: { sessionId: string } }).data;
	const refused = Promise.withResolvers<unknown>();
	const enqueue = host.writer.enqueueControl.bind(host.writer);
	vi.spyOn(host.writer, "enqueueControl").mockImplementation((record, ...rest) => {
		if (Reflect.get(record, "id") === "dialog-answer") refused.resolve(record);
		return enqueue(record, ...rest);
	});
	await host.send({
		type: "extension_ui_response",
		id: "dialog-answer",
		sessionId,
		value: "yes",
		expectedDurableSessionId: "durable-1",
	} as unknown as RpcCommand & { id: string });

	expect(await refused.promise).toMatchObject({ sessionId, errorCode: "session_identity_mismatch" });
	vi.restoreAllMocks();
});

it("compares again when an unload looks its session up a second time", async () => {
	const [expected, next] = [
		await createHarness({ persistSession: true }),
		await createHarness({ persistSession: true }),
	];
	const entries = [expected, next].map(
		({ session }) => ({ state: "open", runtime: { session }, sessionPath: "/s.jsonl" }) as unknown as RpcSessionEntry,
	);
	const tearDown = vi.fn(async () => true);
	try {
		const answered = await unloadSession(
			{
				draining: () => false,
				by: { connectionId: "test-client" },
				lookup: () => entries.shift() as RpcSessionEntry,
				code: String,
				otherRequests: () => 0,
				otherRequestsSettled: async () => {},
				pendingPrompts: () => [],
				otherAttachments: () => 0,
				openChildSessions: () => [],
				tearDown,
			},
			{ type: "unload_session", sessionId: "routing", expectedDurableSessionId: expected.session.sessionId },
		);
		expect(answered).toMatchObject({ success: false, errorCode: "session_identity_mismatch" });
		expect(tearDown).not.toHaveBeenCalled();
	} finally {
		expected.cleanup();
		next.cleanup();
	}
});
