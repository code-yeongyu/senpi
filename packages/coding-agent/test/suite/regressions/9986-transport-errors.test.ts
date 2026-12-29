import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatCompactionFailure } from "../../../src/core/compaction-failure-text.ts";
import { createHarness, type Harness } from "../harness.ts";
import { assistantFailure, createPresentationHarness } from "../provider-error-presentation-harness.ts";

const reset =
	"ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true` in the second argument to fetch() / Connection error.";
const leaked = /verbose|fetch\(\)|ECONNRESET|senpi:no-turn-retry:|socket connection was closed/;

describe("transport errors in the working area (#9986)", () => {
	const views: ReturnType<typeof createPresentationHarness>[] = [];
	const sessions: Harness[] = [];
	function view() {
		vi.useFakeTimers();
		const h = createPresentationHarness();
		views.push(h);
		return h;
	}
	afterEach(() => {
		for (const h of views.splice(0)) h.dispose();
		vi.useRealTimers();
		for (const h of sessions.splice(0)) h.cleanup();
	});

	it("shows one countdown, then one next step, without changing stored diagnostics", async () => {
		const h = view();
		const message = assistantFailure(reset);
		await h.event({ type: "message_start", message });
		await h.event({ type: "message_end", message });
		await h.event({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 2000, errorMessage: reset });
		expect(h.chat.render(120).join("").trim()).toBe("");
		expect(h.status.children).toHaveLength(1);
		expect(h.render(120)).toMatch(/1\/2.*2s.*connection dropped/i);
		await h.event({ type: "auto_retry_end", success: false, attempt: 2, finalError: reset });
		await h.event({ type: "agent_idle" });
		expect(h.status.children).toHaveLength(0);
		expect(h.render(200)).toMatch(/dropped.*2 retries.*try again/i);
		expect(h.render(200).match(/try again/gi)).toHaveLength(1);
		h.expand();
		expect(h.render(200)).not.toMatch(leaked);
		expect(message.errorMessage).toBe(reset);
	});

	it.each(["direct", "manual", "threshold", "history", "suppressed"] as const)(
		"keeps runtime advice out of %s errors even when expanded",
		async (path) => {
			const h = view();
			if (path === "direct") h.mode.showError(reset);
			else if (path === "history") {
				Reflect.get(h.mode, "renderSessionItems").call(h.mode, [assistantFailure(reset)]);
			} else if (path === "suppressed") {
				const message = assistantFailure(`senpi:no-turn-retry:${reset}`);
				await h.event({ type: "message_start", message });
				await h.event({ type: "message_end", message });
			} else {
				await h.event({
					type: "compaction_end",
					reason: path,
					result: undefined,
					aborted: false,
					willRetry: false,
					errorMessage: formatCompactionFailure("compaction", reset),
				});
			}
			expect(h.render(200)).toMatch(/dropped/i);
			h.expand();
			expect(h.render(200)).not.toMatch(leaked);
		},
	);

	it("preserves a provider refusal even when it quotes a transport failure", async () => {
		const h = view();
		const message = assistantFailure(`401 Unauthorized: ${reset}`);
		await h.event({ type: "message_start", message });
		await h.event({ type: "message_end", message });
		expect(h.render(200)).toContain("401 Unauthorized");
		expect(h.render(200)).not.toContain("verbose");
	});

	it.each([true, false])("honors a replay barrier before retry or fallback (suppressed: %s)", async (suppressed) => {
		const h = await createHarness({
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: {
					enabled: true,
					maxRetries: 1,
					baseDelayMs: 1,
					fallbackChains: { "faux/faux-1": ["faux/faux-2"] },
				},
			},
		});
		sessions.push(h);
		const failure = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: suppressed ? `senpi:no-turn-retry:${reset}` : reset,
		});
		if (!suppressed) failure.content = [{ type: "toolCall", id: "once", name: "write", arguments: {} }];
		h.setResponses([failure, fauxAssistantMessage("unexpected replay")]);
		await h.session.prompt("test");
		await h.session.waitForIdle();
		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(h.eventsOfType("retry_fallback_applied")).toHaveLength(0);
	});
});
