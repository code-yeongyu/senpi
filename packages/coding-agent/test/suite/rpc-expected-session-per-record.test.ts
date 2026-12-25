import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createRpcConnectionHandler } from "../../src/modes/rpc/connection-handler.ts";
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
			expect(await caller.request({ type: "list_sessions", expectedDurableSessionId: first })).toMatchObject({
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
