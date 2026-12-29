/**
 * senpi#10023: a client can join a session whose first open is unfinished. What the opener, the joined clients and the
 * host then do to each other, on the real host core with the session's `session_start` held by the test.
 */
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, expect, it, vi } from "vitest";
import { AgentSession } from "../../../src/core/agent-session.ts";
import { dataOf, type RawClient, statusHost } from "../rpc-session-status-support.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

const COMPACT_FLAG = "SENPI_ENGINE_SOCKET_COMPACT_UPDATES";

/** A host on which `opener` has loaded a session and waits for its answer until `start()`. */
async function startingSession(open: Record<string, unknown> = {}) {
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const host = await statusHost({
		extension: (pi) =>
			pi.on("session_start", async () => {
				entered.resolve();
				await gate.promise;
			}),
	});
	const command = {
		type: "open_session",
		sessionPath: join(host.cwd, "joined.jsonl"),
		durableSessionId: "joined",
		retain_on_disconnect: true,
	};
	const watcher = host.client("watcher");
	await watcher.request({ type: "subscribe_sessions", sessions: "all" });
	const opener = host.client("opener");
	const unanswered = opener.request({ ...command, ...open });
	unanswered.catch(() => {});
	await entered.promise;
	const rows = async () =>
		dataOf(await watcher.request({ type: "list_sessions" })).sessions as { sessionId: string; attachments: number }[];
	const [row] = await rows();
	if (row === undefined) throw new Error("the loaded session is not listed");
	return {
		host,
		watcher,
		opener,
		unanswered,
		command,
		sessionId: row.sessionId,
		attachments: async () => (await rows()).find(({ sessionId }) => sessionId === row.sessionId)?.attachments,
		start: () => gate.resolve(),
		async [Symbol.asyncDispose]() {
			gate.resolve();
			await host[Symbol.asyncDispose]();
		},
	};
}

const positions = (client: RawClient, matches: (record: RawClient["inbox"][number]) => boolean): number[] =>
	client.inbox.flatMap((record, index) => (matches(record) ? [index] : []));

const announced = (client: RawClient) => positions(client, (record) => record.type === "session_opened");

it.each(["attach_session", "open_session"] as const)(
	"announces the session once, before the %s that joins it",
	async (type) => {
		await using live = await startingSession();
		const joiner = live.host.client("joiner");
		const join =
			type === "open_session" ? live.command : { type, sessionId: live.sessionId, durableSessionId: "joined" };
		expect(await joiner.request(join)).toMatchObject({ success: true, data: { attached: true } });
		const attached = (record: RawClient["inbox"][number]) =>
			(record.lastChange as { cause?: string } | undefined)?.cause === "attach";
		await live.watcher.waitFor(attached);
		expect(announced(live.watcher)).toHaveLength(1);
		expect(announced(live.watcher)[0]).toBeLessThan(positions(live.watcher, attached)[0] ?? -1);
		live.start();
		expect(await live.unanswered).toMatchObject({ success: true });
		await live.host.writer.flush();
		expect(announced(live.watcher)).toHaveLength(1);
		expect(await live.attachments()).toBe(2);
	},
);

it("stops a turn at once, but never overtakes a prompt that waits for the extensions", async () => {
	await using live = await startingSession();
	const { sessionId } = live;
	const joiner = live.host.client("joiner");
	await joiner.request(live.command);
	expect(await joiner.request({ type: "abort", sessionId })).toMatchObject({ success: true });
	const seen = joiner.inbox.length;
	const accepted = joiner.waitFor((record) => record.type === "queued" && joiner.inbox.indexOf(record) >= seen);
	const prompted = joiner.request({ type: "prompt", sessionId, message: "stop this one" });
	await accepted;
	const aborted = joiner.request({ type: "abort", sessionId });
	// Read after the abort was sent: an abort that did not wait would have been answered by now.
	expect(await joiner.request({ type: "get_state", sessionId })).toMatchObject({ success: true });
	expect(joiner.inbox.filter((record) => record.type === "response" && record.command === "abort")).toHaveLength(1);
	live.start();
	await Promise.all([prompted, aborted]);
});

it("keeps the session and its records for a joined client when the opener fails", async () => {
	await using live = await startingSession();
	const { host, sessionId } = live;
	const joiner = host.client("joiner");
	await joiner.request(live.command);
	vi.spyOn(host.writer.status, "prepareOpen").mockRejectedValueOnce(new Error("the opener fails"));
	live.start();
	expect(await live.unanswered).toMatchObject({ success: false });
	expect(await live.attachments()).toBe(1);
	host.faux.setResponses([fauxAssistantMessage("still served")]);
	const settled = joiner.waitFor((record) => record.type === "agent_settled" && record.sessionId === sessionId);
	expect(await joiner.request({ type: "prompt", sessionId, message: "go on" })).toMatchObject({ success: true });
	await settled;
	expect(joiner.inbox.filter((record) => record.type === "session_closed")).toEqual([]);
});

it.each([
	["a plain open", undefined],
	["a compact open", "abandoned"],
])("releases only its own attachment when the opener of %s leaves", async (_kind, admissionId) => {
	if (admissionId !== undefined) vi.stubEnv(COMPACT_FLAG, "1");
	await using live = await startingSession(admissionId === undefined ? {} : { admissionId });
	const joiner = live.host.client("joiner");
	await joiner.request(live.command);
	expect(await live.attachments()).toBe(2);
	const dropped = live.host.drop("opener");
	live.start();
	await dropped;
	expect(await live.attachments()).toBe(1);
	expect(await joiner.request({ type: "get_state", sessionId: live.sessionId })).toMatchObject({ success: true });
});

it("ends the session for a joined client too when its extensions cannot be bound, and opens it again", async () => {
	const binding = Promise.withResolvers<void>();
	const failing = Promise.withResolvers<void>();
	vi.spyOn(AgentSession.prototype, "bindExtensions").mockImplementationOnce(() => {
		binding.resolve();
		return failing.promise;
	});
	await using host = await statusHost();
	const command = { type: "open_session", sessionPath: join(host.cwd, "failing.jsonl"), durableSessionId: "failing" };
	const unanswered = host.client("opener").request(command);
	await binding.promise;
	const joiner = host.client("joiner");
	const joined = dataOf(await joiner.request(command));
	failing.reject(new Error("the extensions cannot be bound"));
	expect(await unanswered).toMatchObject({ success: false });
	const closed = (record: RawClient["inbox"][number]) =>
		record.type === "session_closed" && record.sessionId === joined.sessionId;
	await joiner.waitFor(closed);
	expect(joiner.inbox.filter(closed)).toHaveLength(1);
	const again = dataOf(await joiner.request(command));
	expect(again.attached).toBeUndefined();
	expect(await joiner.request({ type: "get_state", sessionId: again.sessionId })).toMatchObject({ success: true });
});

it("tells a joined client that the host stopped while the extensions still started", async () => {
	await using live = await startingSession();
	const joiner = live.host.client("joiner");
	await joiner.request(live.command);
	await live.host.core.router.dispose();
	await live.host.writer.flush();
	expect(joiner.inbox).toContainEqual(
		expect.objectContaining({ type: "session_closed", sessionId: live.sessionId, reason: "host_shutdown" }),
	);
	live.start();
	expect(await live.unanswered).toMatchObject({ success: false, error: "session_closing" });
});
