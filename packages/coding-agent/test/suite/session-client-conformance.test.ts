import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import type { QuestionResponse } from "../../src/core/extensions/types.ts";
import { LocalSessionClient } from "../../src/modes/interactive/local-session-client.ts";
import type { SessionClient, SessionRecord } from "../../src/modes/interactive/session-client.ts";
import { SocketSessionClient } from "../../src/modes/interactive/socket-session-client.ts";
import { startEndpoint } from "../helpers/session-control-fixture.ts";
import { createHarness, getAssistantTexts, getMessageText } from "./harness.ts";

// The host stamps each delivery, including two reads of one unchanged lifecycle.
function comparable(value: unknown): unknown {
	return JSON.parse(JSON.stringify(value, (key, field) => (key === "observedAt" ? undefined : field)));
}

// #9993: two presentations of one live owner. Keep every record, in order, including
// derived statuses. Only subscription identity and publication time are client-specific.
async function observe(client: SessionClient) {
	const records: SessionRecord[] = [];
	const idle = Promise.withResolvers<void>();
	const snapshot = await client.attach((record) => {
		records.push(structuredClone(record));
		if (record.type === "session_status" && record.lastChange.cause === "agent_idle") idle.resolve();
	});
	return {
		snapshot,
		idle: idle.promise,
		records: () =>
			records.map((record) => {
				if (record.type !== "session_status") return record;
				const { subscriptionId, lastChange, ...rest } = record;
				return { ...rest, lastChange: { cause: lastChange.cause, by: lastChange.by } };
			}),
	};
}

async function pair() {
	const harness = await createHarness({ persistSession: true });
	const { session } = harness;
	// A session usually runs in a git checkout, and its status names it.
	const git = join(session.sessionManager.getCwd(), ".git");
	mkdirSync(git);
	writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
	const answers: QuestionResponse[] = [];
	const questions = {
		pendingQuestionIds: () => (answers.length ? [] : ["choice"]),
		pendingQuestion: (id: string) => (id === "choice" && !answers.length ? { questions: [] } : undefined),
		answerQuestion: (_id: string, answer: QuestionResponse) => {
			answers.push(answer);
			return true;
		},
	};
	const { endpoint, socket } = await startEndpoint({ harness, questions });
	const local = new LocalSessionClient({ session, questions });
	const peer = new SocketSessionClient({ address: socket, ref: session.sessionId });
	return {
		harness,
		local,
		socket: peer,
		answers,
		async [Symbol.asyncDispose]() {
			try {
				await peer.leave();
			} finally {
				await endpoint.dispose();
				harness.cleanup();
			}
		},
	};
}

describe("SessionClient conformance (#9993)", () => {
	it("presents the same unfinished assistant at the cut and keeps its copy stable", async () => {
		await using rig = await pair();
		const { harness } = rig;
		const reached = Promise.withResolvers<void>();
		const resume = Promise.withResolvers<void>();
		const stop = harness.agent.subscribe((event) => {
			if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
			if (event.assistantMessageEvent.contentIndex !== 0) return;
			reached.resolve();
			return resume.promise;
		});
		harness.setResponses([fauxAssistantMessage([fauxText("part"), fauxText("rest")])]);
		const turn = harness.session.prompt("Two parts");
		try {
			await reached.promise;
			const remote = await observe(rig.socket);
			const owner = await observe(rig.local);
			expect(getMessageText(owner.snapshot.streamingMessage)).toBe("part");
			expect(owner.snapshot.streamingMessage).toEqual(remote.snapshot.streamingMessage);
			resume.resolve();
			await Promise.all([owner.idle, remote.idle]);
			expect(getMessageText(owner.snapshot.streamingMessage)).toBe("part");
			for (const view of [owner, remote]) {
				const updates = view.records().filter((record) => record.type === "message_update");
				expect(getMessageText(updates.at(-1)?.message)).toBe("part\nrest");
			}
		} finally {
			resume.resolve();
			stop();
			await turn;
		}
	});

	it.each(["local", "socket"] as const)("delivers the same ordered turn when %s drives it", async (driver) => {
		await using rig = await pair();
		const { harness, local, socket } = rig;
		harness.setResponses([fauxAssistantMessage("First"), fauxAssistantMessage("Second")]);
		await harness.session.prompt("Seed history");
		const remote = await observe(socket);
		const owner = await observe(local);
		expect(comparable(owner.snapshot.state)).toEqual(comparable(remote.snapshot.state));
		expect(owner.snapshot.entries).toEqual(remote.snapshot.entries);
		const cursor = owner.snapshot.entries.at(-1)?.id;
		if (!cursor) throw new Error("Missing seed entry");
		const page = await local.history(cursor, 1);
		expect(page.entries).toHaveLength(1);
		expect(page).toEqual(await socket.history(cursor, 1));

		const input = { text: "Next" };
		const options = { id: "second-turn", whenBusy: "followUp" } as const;
		const other = driver === "local" ? socket : local;
		expect(await rig[driver].prompt(input, options)).toMatchObject({ disposition: "started" });
		expect(await other.prompt(input, options)).toMatchObject({ duplicate: true, replayed: true });
		await Promise.all([owner.idle, remote.idle]);
		const final = await socket.call("get_snapshot", {});
		const localFinal = await local.call("get_snapshot", {});
		expect(comparable(localFinal.state)).toEqual(comparable(final.state));
		expect(localFinal.entries).toEqual(final.entries);
		expect(getAssistantTexts(harness)).toEqual(["First", "Second"]);
		const records = owner.records();
		expect(records.find((record) => record.type === "session_status")).toMatchObject({ branch: "main" });
		expect(comparable(records)).toEqual(comparable(remote.records()));
		const updates = records.filter((record) => record.type === "message_update");
		expect(getMessageText(updates.at(-1)?.message)).toBe("Second");
	});

	it.each(["local", "socket"] as const)("settles a question only once when %s answers first", async (driver) => {
		await using rig = await pair();
		await observe(rig.socket);
		await observe(rig.local);
		const other = driver === "local" ? rig.socket : rig.local;
		const first = { answers: {}, comment: "accept" };
		expect(await rig[driver].answer("choice", first, { id: "a" })).toBe("applied");
		expect(await other.answer("choice", { cancelled: true }, { id: "b" })).toBe("already_settled");
		expect(rig.answers).toMatchObject([{ comment: "accept" }]);
		expect((await other.call("get_snapshot", {})).state.answeredUiRequests).toEqual([
			{ uiRequestId: "choice", answerId: "a" },
		]);
	});
});
