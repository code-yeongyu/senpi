// R3 hand_link approvals (HAP3): a `prompt` call is asked of this machine's owner only, and missing approval denies it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHostApprovalBroker, type HostApprovalRequest } from "../../src/modes/rpc/host-approval-broker.ts";

const request = (over: Partial<HostApprovalRequest> = {}): HostApprovalRequest => ({
	session: "hosted-1",
	generation: 1,
	family: "shell",
	tool: "bash",
	summary: 'bash {"command":"ls"}',
	...over,
});
const live = () => new AbortController().signal;
afterEach(() => {
	vi.useRealTimers();
});

describe("HAP3 the host approval broker", () => {
	it("with no local answerer present, a question is refused unavailable at once and never listed", async () => {
		const broker = createHostApprovalBroker();
		expect(await broker.ask(request(), live())).toMatchObject({ ok: false, reason: "host_approval_unavailable" });
		expect(broker.list()).toEqual([]);
	});

	it("once admits exactly that call; the next one asks again", async () => {
		const broker = createHostApprovalBroker({ mintId: () => "q1" });
		broker.list();
		const first = broker.ask(request(), live());
		expect(broker.list().map((q) => [q.id, q.family, q.tool])).toEqual([["q1", "shell", "bash"]]);
		expect(broker.answer("q1", "once")).toBe("answered");
		expect(await first).toEqual({ ok: true });
		const second = broker.ask(request(), live());
		expect(broker.list()).toHaveLength(1);
		expect(broker.answer("q1", "deny")).toBe("answered");
		expect(await second).toMatchObject({ ok: false, reason: "host_approval_denied" });
	});

	it("session admits the family for the session's generation until its modes change", async () => {
		let n = 0;
		const broker = createHostApprovalBroker({ mintId: () => `q${++n}` });
		broker.list();
		const asked = broker.ask(request(), live());
		broker.answer("q1", "session");
		expect(await asked).toEqual({ ok: true });
		expect(await broker.ask(request(), live())).toEqual({ ok: true });
		const otherFamily = broker.ask(request({ family: "write" }), live());
		const nextGeneration = broker.ask(request({ generation: 2 }), live());
		const otherSession = broker.ask(request({ session: "hosted-2" }), live());
		expect(broker.list()).toHaveLength(3);
		broker.forgetSession("hosted-1");
		const afterChange = broker.ask(request(), live());
		expect(broker.list()).toHaveLength(4);
		for (const q of broker.list()) broker.answer(q.id, "deny");
		for (const settled of await Promise.all([otherFamily, nextGeneration, otherSession, afterChange]))
			expect(settled).toMatchObject({ ok: false, reason: "host_approval_denied" });
	});

	it("an unanswered question is denied at its deadline, and a later answer finds nothing", async () => {
		vi.useFakeTimers();
		const broker = createHostApprovalBroker({ mintId: () => "q1", timeoutMs: 120_000, now: () => Date.now() });
		broker.list();
		const asked = broker.ask(request(), live());
		await vi.advanceTimersByTimeAsync(120_000);
		expect(await asked).toMatchObject({ ok: false, reason: "host_approval_timeout" });
		expect(broker.answer("q1", "once")).toBe("unknown");
		expect(broker.list()).toEqual([]);
	});

	it("an aborted call ends its question as a denial", async () => {
		const broker = createHostApprovalBroker({ mintId: () => "q1" });
		broker.list();
		const controller = new AbortController();
		const asked = broker.ask(request(), controller.signal);
		controller.abort();
		expect(await asked).toMatchObject({ ok: false, reason: "host_approval_denied" });
		expect(broker.list()).toEqual([]);
	});

	it("an answerer that stopped listing is no longer present", async () => {
		let at = 0;
		const broker = createHostApprovalBroker({ now: () => at, presenceMs: 15_000 });
		broker.list();
		at = 15_001;
		expect(await broker.ask(request(), live())).toMatchObject({ ok: false, reason: "host_approval_unavailable" });
	});
});
