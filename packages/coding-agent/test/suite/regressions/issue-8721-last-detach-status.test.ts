import { expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { assistantMessage, opened } from "../rpc-inprocess-host-metrics.ts";
import { dataOf, statusHost, statusRecords } from "../rpc-session-status-support.ts";

// #8721: removal from list_sessions must also remove the handle from an unattached subscriber's mirror.
it.each(["disconnect", "release_attachment"])(
	"publishes one terminal on final %s without retiring history",
	async (how) => {
		await using host = await statusHost();
		const owner = host.client("owner");
		const observer = host.client("observer");
		const unrelated = host.client("unrelated");
		const filtered = host.client("filtered");
		const history = SessionManager.create(host.cwd, host.agentDir);
		const durableSessionId = history.getSessionId();
		const sessionPath = history.getSessionFile();
		try {
			history.appendMessage(assistantMessage("before detach"));
			await history.persistHeaderNow();
		} finally {
			history.dispose();
		}
		const open = { type: "open_session", cwd: host.cwd, sessionPath };
		const { sessionId } = opened(await owner.request(open), 0);
		const sub = dataOf(await observer.request({ type: "subscribe_sessions", sessions: "all" }));
		dataOf(await filtered.request({ type: "subscribe_sessions", sessions: { ids: ["rpc-other"] } }));
		expect(sub.snapshot).toMatchObject([{ sessionId, durableSessionId, status: "idle", attachments: 1 }]);

		if (how === "disconnect") await host.drop(owner.name);
		else
			expect(dataOf(await owner.request({ type: "release_attachment", sessionId }))).toMatchObject({
				deferred: false,
			});
		await host.writer.flush();
		expect(dataOf(await observer.request({ type: "list_sessions" })).sessions).toEqual([]);
		const changes = statusRecords(observer, String(sub.subscriptionId));
		expect(changes).toMatchObject([
			{
				sessionId,
				durableSessionId,
				seq: Number(sub.seq) + 1,
				status: "closed",
				reason: "last_detach",
				attachments: 0,
				lastChange: { cause: "close" },
			},
		]);
		const closed = observer.inbox.filter((r) => r.type === "session_closed" && r.sessionId === sessionId);
		expect(closed).toMatchObject([{ reason: "last_detach" }]);
		expect(observer.inbox.indexOf(closed[0])).toBeLessThan(observer.inbox.indexOf(changes[0]));
		// #8732: another connection's final detach must not change an independent session's event stream.
		for (const peer of [unrelated, filtered]) {
			expect(peer.inbox.filter((r) => r.type === "session_closed" || r.type === "session_status")).toEqual([]);
		}
		expect([...owner.inbox, ...observer.inbox].some((r) => r.command === "close_session")).toBe(false);

		const reopened = opened(await observer.request(open), 1);
		expect(reopened.sessionId).not.toBe(sessionId);
		expect(reopened.state.sessionId).toBe(durableSessionId);
		const messages = dataOf(await observer.request({ type: "get_messages", sessionId: reopened.sessionId })).messages;
		expect(messages).toContainEqual(
			expect.objectContaining({ role: "assistant", content: [{ type: "text", text: "before detach" }] }),
		);
	},
);

it("only reports detach while another hold survives or the session is retained", async () => {
	await using host = await statusHost();
	const owner = host.client("owner");
	const other = host.client("other");
	const observer = host.client("observer");
	const session = opened(await owner.request({ type: "open_session", cwd: host.cwd, retain_on_disconnect: true }), 0);
	const { sessionId } = session;
	dataOf(await other.request({ type: "open_session", cwd: host.cwd, sessionPath: session.state.sessionFile }));
	const sub = dataOf(await observer.request({ type: "subscribe_sessions" }));
	await host.drop(owner.name);
	dataOf(await other.request({ type: "release_attachment", sessionId }));
	await host.writer.flush();
	expect(statusRecords(observer, String(sub.subscriptionId))).toMatchObject([
		{ sessionId, status: "idle", attachments: 1, lastChange: { cause: "detach" } },
		{ sessionId, status: "idle", attachments: 0, lastChange: { cause: "detach" } },
	]);
	expect(observer.inbox.some((r) => r.type === "session_closed")).toBe(false);
});
