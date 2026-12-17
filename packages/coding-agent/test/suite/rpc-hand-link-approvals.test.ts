/**
 * R3 hand_link approvals (HAP4), end to end over a real Unix socket: a hosted brain's call runs on this machine only
 * when the owner's mode (stamped by this machine's forwarder) allows it, or when the owner answers a `prompt` question
 * on a LOCAL connection of this host. The brain's own delegated connection can neither read nor answer a question.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { createHostApprovalBroker, type HostApprovalBroker } from "../../src/modes/rpc/host-approval-broker.ts";
import { HAND_LINK_FAMILIES } from "../../src/modes/rpc/hand-approvals.ts";
import { type DelegatedHost, startHost } from "./rpc-delegated-host-support.ts";
import { BRAIN_A, brain, brainPeer, call, handLinkOn, handProbe, pump, resultText } from "./rpc-hand-link-support.ts";

let host: DelegatedHost | undefined;
afterEach(async () => {
	await host?.dispose();
	host = undefined;
});

const stamp = (mode: "deny" | "prompt" | "allow") => ({
	v: 1,
	modes: Object.fromEntries(HAND_LINK_FAMILIES.map((family) => [family, mode])),
});

/** A host whose broker tells the test the moment a question is asked. */
async function start() {
	const broker = createHostApprovalBroker();
	const asked: Array<() => void> = [];
	const watched: HostApprovalBroker = {
		...broker,
		ask: (request, signal) => {
			const answer = broker.ask(request, signal);
			for (const notify of asked.splice(0)) notify();
			return answer;
		},
	};
	host = await startHost({ handLink: handLinkOn(handProbe(), watched) });
	const nextQuestion = (): Promise<void> => new Promise((resolve) => void asked.push(resolve));
	return { host, peer: await brainPeer(host, BRAIN_A), local: await host.proven(), nextQuestion };
}

it("a call with no stamp, or a deny stamp, never runs and says why", async () => {
	const { host, peer } = await start();
	for (const [generation, mode] of [
		[1, null],
		[2, "deny"],
	] as const) {
		const hosted = brain("hosted-1", generation);
		const result = await pump(peer, hosted, call(hosted, host.cwd, "count", {}), mode === null ? null : stamp(mode));
		expect(resultText(result)).toContain('The "other" call did not run');
	}
	expect(existsSync(join(host.cwd, "count.txt"))).toBe(false);
});

it("the brain's delegated connection can neither list nor answer a question; only a local one can", async () => {
	const { host, peer, local, nextQuestion } = await start();
	expect(await local.send({ type: "host_approval_list" })).toMatchObject({ success: true, data: { approvals: [] } });
	const hosted = brain("hosted-1", 1);
	const asked = nextQuestion();
	const running = pump(peer, hosted, call(hosted, host.cwd, "count", {}), stamp("prompt"));
	await asked;
	// A delegated connection is refused before the handler unless it holds device_admin, and by the handler if it does.
	const admin = await brainPeer(host, { deviceId: "hb-admin" }, ["hand_link", "device_admin"]);
	expect(await peer.send({ type: "host_approval_list" })).toMatchObject({ errorCode: "delegation_local_only" });
	expect(await admin.send({ type: "host_approval_list" })).toMatchObject({ error: "host_approval_relayed" });
	const listed = await local.send({ type: "host_approval_list" });
	const approvals = (listed.data as { approvals: Array<{ id: string; family: string; tool: string }> }).approvals;
	expect(approvals.map(({ family, tool }) => ({ family, tool }))).toEqual([{ family: "other", tool: "count" }]);
	const approvalId = approvals[0]?.id;
	expect(await peer.send({ type: "host_approval_answer", approvalId, decision: "once" })).toMatchObject({
		errorCode: "delegation_local_only",
	});
	expect(await admin.send({ type: "host_approval_answer", approvalId, decision: "once" })).toMatchObject({
		error: "host_approval_relayed",
	});
	expect(await local.send({ type: "host_approval_answer", approvalId, decision: "once" })).toMatchObject({
		success: true,
		data: { answered: true },
	});
	expect(resultText(await running)).toBe(`counted in ${host.cwd}`);
	expect(readFileSync(join(host.cwd, "count.txt"), "utf8")).toBe("x");
});

it("once admits only that call: the next one asks again, and a local deny refuses it", async () => {
	const { host, peer, local, nextQuestion } = await start();
	await local.send({ type: "host_approval_list" });
	const hosted = brain("hosted-1", 1);
	for (const decision of ["once", "deny"] as const) {
		const asked = nextQuestion();
		const running = pump(peer, hosted, call(hosted, host.cwd, "count", {}), stamp("prompt"));
		await asked;
		const listed = await local.send({ type: "host_approval_list" });
		const [question] = (listed.data as { approvals: Array<{ id: string }> }).approvals;
		await local.send({ type: "host_approval_answer", approvalId: question?.id, decision });
		await running;
	}
	expect(readFileSync(join(host.cwd, "count.txt"), "utf8")).toBe("x");
});

it("with no local answerer present, a prompt call is refused at once", async () => {
	const { host, peer } = await start();
	const hosted = brain("hosted-1", 1);
	const result = await pump(peer, hosted, call(hosted, host.cwd, "count", {}), stamp("prompt"));
	expect(resultText(result)).toContain("nobody there is answering approvals right now");
	expect(existsSync(join(host.cwd, "count.txt"))).toBe(false);
});
