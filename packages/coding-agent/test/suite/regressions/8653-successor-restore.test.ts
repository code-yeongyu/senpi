import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { handoffHost } from "../../../src/modes/rpc/host-handoff.ts";
import { readHostStatus } from "../../../src/modes/rpc/host-status.ts";
import { HeldAnthropicModel, JsonlPeer } from "../../helpers/rpc-generation-support.ts";
import {
	endpointScratch,
	hostArgs,
	hostEnv,
	realHost,
	supervisorLaunch,
	sweepEndpointScratches,
	tracked,
	trackSupervisor,
} from "../../helpers/rpc-host-endpoint-scratch.ts";
import { openWithTurn } from "../../helpers/rpc-restart-retained-support.ts";
import { connectPeer, messageText } from "../../helpers/rpc-socket-host-support.ts";

// senpi#8653, oh-my-openagent#16768: keep one predecessor turn open across the handoff so the
// successor has real parks and the test controls when takeover may finish.
describe.skipIf(process.platform === "win32")("successor takeover", () => {
	let model: HeldAnthropicModel;
	let qa: ReturnType<typeof endpointScratch>;

	afterAll(sweepEndpointScratches);
	beforeAll(async () => {
		model = await HeldAnthropicModel.start({ keyed: true });
		tracked.models.push(model);
		qa = endpointScratch("8653", model.origin);
		await realHost(qa, qa.legacy);
		const old = await connectPeer(qa.legacy);
		try {
			await openWithTurn(old.peer, qa.cwd, "one");
			await openWithTurn(old.peer, qa.cwd, "two");
			const pinned = await openWithTurn(old.peer, qa.cwd, "pin");
			old.peer.write({ id: "hold", type: "prompt", sessionId: pinned.handle, message: "[hold:old]" });
			await model.arrived("old");
		} finally {
			old.socket.destroy();
		}
		// A real host's start and three turns, not what this file asserts: the allowance the other handover files give it.
	}, 240_000);

	it("reports restoring while another client lists and prompts a live successor session", async () => {
		const target = { socket: qa.legacy, agentDir: qa.agentDir };
		const handed = await handoffHost({
			...target,
			hostArgs: hostArgs(),
			env: hostEnv(qa),
			_test: { launch: supervisorLaunch, readinessTimeoutMs: 60_000 },
		});
		if (handed.action !== "handoff") throw new Error(`handoff refused: ${handed.action}`);
		trackSupervisor(handed.pid);

		const next = await connectPeer(qa.legacy);
		const live = await openWithTurn(next.peer, qa.cwd, "new").finally(() => next.socket.destroy());
		const sessionId = live.handle;
		const sender = await JsonlPeer.connect(qa.legacy);
		tracked.peers.push(sender);
		await vi.waitFor(
			async () => {
				const listing = await sender.request({ type: "list_sessions", id: crypto.randomUUID() });
				expect(listing.data).toMatchObject({
					handover: { predecessor_draining: true },
					sessions: expect.arrayContaining([expect.objectContaining({ sessionId })]),
				});
			},
			{ timeout: 20_000 },
		);
		const during = await readHostStatus(target);
		const attach = await sender.request({
			id: "attach",
			type: "attach_session",
			sessionId,
			durableSessionId: live.durableId,
		});
		expect(attach, String(attach.error)).toMatchObject({ success: true });
		const settled = sender.waitFor((r) => r.type === "agent_settled" && r.sessionId === sessionId);
		const message = "delivered during restore";
		expect(await sender.request({ id: "send", type: "prompt", sessionId, message })).toMatchObject({ success: true });
		await settled;
		const transcript = await sender.request({ id: "read", type: "get_messages", sessionId });
		const data = transcript.data;
		if (!data || typeof data !== "object" || !("messages" in data) || !Array.isArray(data.messages))
			throw new Error("missing transcript");
		expect(data.messages.map(messageText).filter((text) => text === message)).toEqual([message]);
		expect(during.lifecycle).toBe("restoring");
		model.release("old");
		await vi.waitFor(
			async () => {
				expect((await readHostStatus(target)).lifecycle).toBe("ready");
			},
			{ timeout: 20_000 },
		);
	});
});
