/**
 * senpi#10023: the first open of a session held its retirement lock until it had answered. While that answer was
 * outstanding, every other open of the session was refused `retirement_store_unavailable`, although the session was
 * loaded and the store was healthy. Real socket hosts; a gate file, not a timer, decides when the slow step ends.
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeModelServer } from "../../helpers/rpc-fake-model.ts";
import { writeRpcModelsJson } from "../../helpers/rpc-hermetic.ts";
import type { JsonlPeer, RecordValue } from "../../helpers/rpc-jsonl-peer.ts";
import {
	type OpenedSession,
	openWithTurn,
	runTurn,
	type Scratch,
	startHost,
	stopHost,
} from "../../helpers/rpc-restart-retained-support.ts";
import { connectPeer, messageText, openedSessionId, scratch } from "../../helpers/rpc-socket-host-support.ts";

/** Longer than the 10 s after which the host used to refuse, so a refusal is read as one and never as a timeout. */
const ANSWER_MS = 20_000;
/** Two host starts and a turn. */
const SETUP_MS = 120_000;

type SlowStep = "session_start" | "load";

/** An extension that announces it reached `step` and stays there until the gate file exists. */
function installGate(qa: Scratch, step: SlowStep) {
	const reached = join(qa.root, "reached");
	const gate = join(qa.root, "gate");
	mkdirSync(join(qa.agentDir, "extensions"), { recursive: true });
	writeFileSync(
		join(qa.agentDir, "extensions", "gate.ts"),
		`import { existsSync, writeFileSync } from "node:fs";
const wait = async () => {
	writeFileSync(${JSON.stringify(reached)}, "");
	while (!existsSync(${JSON.stringify(gate)})) await new Promise((resolve) => setTimeout(resolve, 20));
};
export default ${step === "load" ? "async () => { await wait(); }" : '(pi) => { pi.on("session_start", wait); }'};
`,
	);
	return {
		reached: () => expect.poll(() => existsSync(reached), { timeout: ANSWER_MS, interval: 20 }).toBe(true),
		open: () => writeFileSync(gate, ""),
	};
}

const open = (peer: JsonlPeer, id: string, session: OpenedSession, retain = true): Promise<RecordValue> =>
	peer.request(
		{ id, type: "open_session", sessionPath: session.sessionFile, ...(retain ? { retain_on_disconnect: true } : {}) },
		ANSWER_MS,
	);

/** Before each test: a host restarted over one closed session with a finished turn, whose next open stops in `step`. */
function gatedHost(step: SlowStep, waitMs?: string) {
	let qa: Scratch;
	let session: OpenedSession;
	let gate: ReturnType<typeof installGate>;
	let fake: Awaited<ReturnType<typeof startFakeModelServer>>;
	const sockets: Awaited<ReturnType<typeof connectPeer>>["socket"][] = [];
	const connect = async () => {
		const peer = await connectPeer(qa.socketPath);
		sockets.push(peer.socket);
		return peer;
	};
	beforeEach(async () => {
		if (waitMs !== undefined) vi.stubEnv("SENPI_OPEN_IN_PROGRESS_WAIT_MS", waitMs);
		qa = scratch(`10023-${step === "load" ? "load" : "start"}`);
		fake = await startFakeModelServer();
		writeRpcModelsJson(qa.agentDir, fake.origin);
		const first = await startHost(qa);
		const { peer } = await connect();
		session = await openWithTurn(peer, qa.cwd, "before", SETUP_MS / 2);
		// Closed, so nothing on the next host opens it before a client of the test does.
		await peer.request({ id: "close", type: "close_session", sessionId: session.handle });
		await stopHost(first, "SIGTERM");
		gate = installGate(qa, step);
		await startHost(qa);
	}, SETUP_MS);
	afterEach(async () => {
		gate?.open();
		for (const socket of sockets.splice(0)) socket.destroy();
		await fake?.close();
	});
	return { connect, fixture: () => ({ qa, session, gate }) };
}

const heldLocks = (qa: Scratch): string[] =>
	existsSync(join(qa.agentDir, "retired-sessions"))
		? readdirSync(join(qa.agentDir, "retired-sessions")).filter((name) => name.endsWith(".lock"))
		: [];

/** Resolves with the answer, or once the 10 s have passed after which such an open used to be refused. */
const answeredOrPastOldLimit = (answer: Promise<RecordValue>) =>
	Promise.race([answer, new Promise((resolve) => setTimeout(resolve, 11_000))]);

describe.skipIf(process.platform === "win32")("while a loaded session's extensions start (senpi#10023)", () => {
	const { connect, fixture } = gatedHost("session_start");

	it("attaches later clients to the session although its first open has not answered", async () => {
		const { qa, session, gate } = fixture();
		const first = await connect();
		const unanswered = open(first.peer, "first", session);
		await gate.reached();

		const second = await connect();
		const attached = await open(second.peer, "second", session);
		expect(attached).toMatchObject({ success: true, data: { attached: true, durableSessionId: session.durableId } });
		expect(first.peer.messages.some((message) => message.id === "first" && message.type === "response")).toBe(false);
		expect(heldLocks(qa)).toEqual([]);
		// A loaded session is read at once: its transcript does not wait for the extensions still starting.
		const sessionId = openedSessionId(attached);
		const transcript = await second.peer.request({ id: "read", type: "get_messages", sessionId }, ANSWER_MS);
		expect((transcript.data as { messages: unknown[] }).messages.map(messageText)).toContain(session.prompt);

		gate.open();
		expect(await unanswered).toMatchObject({ success: true, data: { sessionId } });
		// One binding serves both clients: the turn reaches each of them exactly once.
		await runTurn(second.peer, sessionId, "after-both-attached");
		const starts = (peer: JsonlPeer) => peer.messages.filter((message) => message.type === "agent_start").length;
		expect([starts(first.peer), starts(second.peer)]).toEqual([1, 1]);
	});

	it("keeps serving the next clients after the first one disconnected without an answer", async () => {
		const { session, gate } = fixture();
		const gone = await connect();
		void open(gone.peer, "gone", session).catch(() => {});
		await gate.reached();
		gone.socket.destroy();

		for (const id of ["next-1", "next-2", "next-3"]) {
			const next = await connect();
			expect(await open(next.peer, id, session)).toMatchObject({ success: true, data: { attached: true } });
			next.socket.destroy();
		}
	});

	it("serves the next client when the one that left had not asked to keep the session", async () => {
		const { session, gate } = fixture();
		const gone = await connect();
		void open(gone.peer, "gone", session, false).catch(() => {});
		await gate.reached();
		gone.socket.destroy();

		const next = await connect();
		// It joins the session, or opens it again once the abandoned one has closed: never a refusal either way.
		const reopened = open(next.peer, "next", session, false);
		await answeredOrPastOldLimit(reopened);
		gate.open();
		const answer = await reopened;
		expect(answer).toMatchObject({ success: true });
		await runTurn(next.peer, openedSessionId(answer), "after-reopen");
	});
});

describe.skipIf(process.platform === "win32")("while a session still loads (senpi#10023)", () => {
	const { connect, fixture } = gatedHost("load");

	it("lets the next client wait for the load that the client before it has abandoned", async () => {
		const { session, gate } = fixture();
		const gone = await connect();
		void open(gone.peer, "gone", session).catch(() => {});
		await gate.reached();
		gone.socket.destroy();

		const next = await connect();
		const attaching = open(next.peer, "next", session);
		await answeredOrPastOldLimit(attaching);
		gate.open();
		expect(await attaching).toMatchObject({ success: true, data: { attached: true } });
	});
});

describe.skipIf(process.platform === "win32")("when a load outlasts the wait for it (senpi#10023)", () => {
	const { connect, fixture } = gatedHost("load", "1000");

	it("names the open in progress, not the retirement store", async () => {
		const { session, gate } = fixture();
		const first = await connect();
		const unanswered = open(first.peer, "first", session);
		await gate.reached();

		const second = await connect();
		expect(await open(second.peer, "second", session)).toMatchObject({
			success: false,
			errorCode: "session_path_in_use",
			errorData: { reason: "open_in_progress", retry_after_ms: expect.any(Number) },
		});
		gate.open();
		expect(await unanswered).toMatchObject({ success: true });
		expect(await open(second.peer, "retry", session)).toMatchObject({ success: true, data: { attached: true } });
	});
});
