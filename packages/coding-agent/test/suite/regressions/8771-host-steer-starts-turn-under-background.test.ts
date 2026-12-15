import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { RpcClient, RpcClientEvent } from "../../../src/modes/rpc/rpc-client.ts";
import { runHostSessionRequest } from "../../../src/modes/rpc/host-session-runner.ts";
import { cleanupHostSessionRigs, nextEvent, rig } from "../host-session-support.ts";

afterEach(cleanupHostSessionRigs, 120_000);

// Live background work that outlives the turn, owned by an agent-dir extension: `/release-bg` ends it.
const BACKGROUND_HOLDER = `export default function (pi) {
	const publish = (activeCount) => pi.events.emit("wake_source_state", { source: "regression-8771", activeCount });
	pi.on("session_start", () => publish(1));
	pi.registerCommand("release-bg", { description: "End the held background work", handler: async () => publish(0) });
}
`;

function nextLifecycle(client: RpcClient, sessionId: string, state: string): Promise<RpcClientEvent> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(() => {
			unsubscribe();
			reject(new Error(`Missing session_lifecycle ${state}`));
		}, 20_000);
		const unsubscribe = client.onEvent((event) => {
			const record = event as { type: string; sessionId?: string; lifecycle?: { state?: string } };
			if (record.type !== "session_lifecycle" || record.sessionId !== sessionId) return;
			if (record.lifecycle?.state !== state) return;
			clearTimeout(timer);
			unsubscribe();
			resolve(event);
		});
	});
}

async function assistantTexts(target: Parameters<typeof runHostSessionRequest>[0]["target"], ref: string) {
	const read = await runHostSessionRequest({ action: "read", target, ref, messages: true });
	const messages = read.payload.messages as { role: string; content: unknown }[];
	return messages
		.filter((message) => message.role === "assistant")
		.map((message) =>
			Array.isArray(message.content)
				? message.content
						.filter((part: { type?: string }) => part.type === "text")
						.map((part: { text?: string }) => part.text ?? "")
						.join("")
				: String(message.content),
		);
}

// senpi#8771: `host session steer` on a session whose only work is background work parked the steer behind a turn
// nothing would start, so the session reported running (and `wait --until idle` timed out) until the background ended.
it("answers a steer exactly once while background work is still live, and not again when it ends", async () => {
	const { client, opened, target, ref } = await rig(false, {}, (agentDir) => {
		mkdirSync(join(agentDir, "extensions"), { recursive: true });
		writeFileSync(join(agentDir, "extensions", "background-holder.js"), BACKGROUND_HOLDER);
	});
	await client.openSession({ sessionPath: String(opened.payload.sessionPath) });
	const sessionId = ref;

	// Given a finished turn that left background work running.
	const waiting = nextLifecycle(client, sessionId, "waiting_background");
	const firstIdle = nextEvent(client, "agent_idle");
	expect(await runHostSessionRequest({ action: "prompt", target, ref, text: "start the watch" })).toMatchObject({
		exitCode: 0,
		payload: { disposition: "started" },
	});
	await firstIdle;
	await waiting;

	// When a steer arrives while no turn runs.
	const answered = nextEvent(client, "agent_idle");
	const backToBackground = nextLifecycle(client, sessionId, "waiting_background");
	expect(await runHostSessionRequest({ action: "steer", target, ref, text: "unique-8771 answer only" })).toMatchObject(
		{ exitCode: 0, payload: { disposition: "started", streaming: false } },
	);

	// Then it is answered before the background work ends, and nothing stays parked.
	await answered;
	await backToBackground;
	expect(await client.getSteeringMessages()).toEqual([]);
	expect(await assistantTexts(target, ref)).toEqual(["ok", "unique-8771"]);
	expect(await runHostSessionRequest({ action: "wait", target, ref, until: "idle", timeoutMs: 20_000 })).toMatchObject(
		{ exitCode: 0 },
	);

	// And ending the background work replays nothing.
	const done = nextLifecycle(client, sessionId, "done");
	expect(await runHostSessionRequest({ action: "prompt", target, ref, text: "/release-bg" })).toMatchObject({
		exitCode: 0,
		payload: { disposition: "handled" },
	});
	await done;
	expect(await assistantTexts(target, ref)).toEqual(["ok", "unique-8771"]);
}, 120_000);
