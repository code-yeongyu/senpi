import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatCompactionFailure } from "../../../src/core/compaction-failure-text.ts";
import { classifyCredentialFailure } from "../../../src/core/credential-pool/classify.ts";
import { rotationErrorFromEvent } from "../../../src/core/credential-pool/rotation-events.ts";
import { exportFromFile } from "../../../src/core/export-html/index.ts";
import { nextRetryWait } from "../../../src/core/retry-wait.ts";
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

	// #10009: a local operation can fail with the same socket code as a model request.
	it.each(["Could not move session: connect ECONNREFUSED", "Failed to export session: write EPIPE"])(
		"keeps the local operation in %s",
		(error) => {
			const h = view();
			h.mode.showError(error);
			expect(h.render(120)).toContain(error);
			expect(h.render(120)).not.toContain("provider");
		},
	);

	// #10009: the step chosen by compaction must survive both routes out of the retry indicator.
	it.each([
		["manual", "compaction", false, "Compact again"],
		["threshold", "auto-compaction", true, "Compact again"],
		["overflow", "overflow-recovery", true, "Send the message again"],
	] as const)("keeps one %s recovery step after a reset", async (reason, kind, retried, step) => {
		const h = view();
		if (retried) {
			await h.event({
				type: "summarization_retry_scheduled",
				attempt: 1,
				maxAttempts: 1,
				delayMs: 2000,
				errorMessage: reset,
			});
			await h.event({ type: "summarization_retry_finished" });
		}
		const errorMessage = formatCompactionFailure(kind, reset);
		await h.event({
			type: "compaction_end",
			reason,
			result: undefined,
			aborted: false,
			willRetry: false,
			errorMessage,
		});
		await h.event({ type: "agent_idle" });
		h.expand();
		const text = h.render(200);
		expect(text.split(step)).toHaveLength(2);
		expect(text.match(/dropped/gi)).toHaveLength(1);
		expect(text).not.toMatch(/Check your connection and try again|Retrying|\/model/);
		expect(text).not.toMatch(leaked);
		expect(errorMessage).toContain(`Cause: ${reset}`);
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

	it("ends a transport retry on the refusal itself, not a second copy or a stale network notice", async () => {
		const h = view();
		await h.event({ type: "auto_retry_start", attempt: 1, maxAttempts: 2, delayMs: 2000, errorMessage: reset });
		const refusal = assistantFailure("401 Unauthorized: incorrect API key");
		await h.event({ type: "message_start", message: refusal });
		await h.event({ type: "message_end", message: refusal });
		await h.event({ type: "auto_retry_end", success: false, attempt: 1, finalError: refusal.errorMessage });
		await h.event({ type: "agent_idle" });
		expect(h.render(200).match(/401 Unauthorized/g)).toHaveLength(1);
		expect(h.render(200)).not.toMatch(/connection dropped|Retry failed after|Retrying/i);
	});

	it("uses a short reason in the published wait without changing the event", () => {
		const event = {
			type: "auto_retry_start" as const,
			attempt: 1,
			maxAttempts: 2,
			delayMs: 3000,
			errorMessage: reset,
		};
		expect(nextRetryWait(undefined, event, 0)?.error).toBe("connection dropped");
		expect(event.errorMessage).toBe(reset);
	});

	it("keeps diagnostics in the session but out of the exported conversation and tree", async () => {
		const root = mkdtempSync(join(tmpdir(), "transport-export-"));
		try {
			const input = join(root, "error.jsonl");
			const timestamp = new Date().toISOString();
			const header = { type: "session", version: 3, id: "transport", timestamp, cwd: root };
			const entry = { type: "message", id: "failure", parentId: null, timestamp, message: assistantFailure(reset) };
			const stored = `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`;
			writeFileSync(input, stored);
			const html = readFileSync(await exportFromFile(input, join(root, "error.html")), "utf8");
			const encoded = /<script id="session-data" type="application\/json">([^<]+)<\/script>/.exec(html)?.[1];
			if (!encoded) throw new Error("missing session data");
			const session = Buffer.from(encoded, "base64").toString("utf8");
			expect(session).toContain("dropped");
			expect(session).not.toMatch(leaked);
			expect(readFileSync(input, "utf8")).toBe(stored);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("does not rotate credentials when the terminal error alone carries a tool call", () => {
		const error = assistantFailure(reset);
		error.content = [{ type: "toolCall", id: "write", name: "write", arguments: {} }];
		const cause = rotationErrorFromEvent({ type: "error", reason: "error", error });
		expect(classifyCredentialFailure(cause).kind).toBe("fail_request");
		expect(error.errorMessage).toBe(reset);
	});

	it("does not interpret a cancelled stream's missing terminal event as permission to retry", () => {
		const error = assistantFailure("OpenAI Responses stream ended before a terminal response event");
		error.stopReason = "aborted";
		const cause = rotationErrorFromEvent({ type: "error", reason: "aborted", error });
		expect(classifyCredentialFailure(cause).kind).toBe("fail_request");
	});

	it.each([
		["marked reset", `senpi:no-turn-retry:${reset}`, false],
		["reset after a tool", reset, true],
		["gateway timeout after a tool", "504 Gateway Timeout", true],
		["suppressed request repair", "senpi:no-turn-retry:400 invalid_request_error: Connection error.", false],
		["request repair after a tool", "400 invalid_request_error: read ECONNRESET", true],
	] as const)("does not replay a %s on this model or another", async (_label, errorMessage, withTool) => {
		const h = await createHarness({
			api: "anthropic-messages",
			provider: "anthropic",
			models: [{ id: "faux-1" }, { id: "faux-2" }],
			settings: {
				retry: {
					enabled: true,
					maxRetries: 1,
					baseDelayMs: 1,
					fallbackChains: { "anthropic/faux-1": ["anthropic/faux-2"] },
				},
			},
		});
		sessions.push(h);
		const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage });
		if (withTool) failure.content = [{ type: "toolCall", id: "once", name: "write", arguments: {} }];
		h.setResponses([failure, fauxAssistantMessage("unexpected replay")]);
		await h.session.prompt("test");
		await h.session.waitForIdle();
		expect(h.faux.state.callCount).toBe(1);
		expect(h.eventsOfType("auto_retry_start")).toHaveLength(0);
		expect(h.eventsOfType("retry_fallback_applied")).toHaveLength(0);
	});
});
