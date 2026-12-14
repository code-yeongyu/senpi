import fs from "node:fs";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import { beginDeliveryOperation, deliveryGate, observeSummaryRetries } from "../../../src/core/delivery-timing.ts";
import { WakeScheduler } from "../../../src/modes/interactive/session-control-wake.ts";
import { createHarness } from "../harness.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function capture(hold?: (complete: (error: Error | null, written: number) => void) => void) {
	vi.stubEnv("SENPI_DELIVERY_TIMING", "1");
	const lines: string[] = [];
	const write = fs.write;
	vi.spyOn(fs, "write").mockImplementation((fd, chunk, ...args) => {
		if (fd !== 2 || typeof chunk !== "string" || (!hold && !chunk.startsWith("senpi delivery-timing "))) {
			return Reflect.apply(write, fs, [fd, chunk, ...args]);
		}
		lines.push(chunk.replace(/^senpi delivery-timing /, "").trim());
		const callback = args.at(-1);
		if (typeof callback !== "function") throw new Error("diagnostic write needs a completion callback");
		if (hold) hold((error, written) => callback(error, written, chunk));
		else callback(null, chunk.length, chunk);
	});
	return lines;
}

it("never waits on a stalled diagnostic reader and resumes after a partial write and a broken pipe", async () => {
	const writes: Array<(error: Error | null, written: number) => void> = [];
	const lines = capture((complete) => writes.push(complete));
	await expect(deliveryGate(true, "final", async () => 42)).resolves.toBe(42);
	expect(lines).toEqual(["final start"]);
	expect(writes).toHaveLength(1);
	writes[0](null, "senpi delivery-timing final ".length);
	expect(lines[1]).toBe("start");
	writes[1](null, "start\n".length);
	expect(lines[2]).toMatch(/^final finish \d+\.\d{3}ms$/);
	writes[2](new Error("disconnected"), 0);
	await expect(deliveryGate(true, "pre_prompt", async () => 43)).resolves.toBe(43);
	expect(lines[3]).toBe("pre_prompt start");
	writes[3](new Error("disconnected"), 0);
});

it.each(["pre_prompt", "final"] as const)(
	"distinguishes the %s gate when both compactions report pre_prompt",
	async (gate) => {
		const lines = capture();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const idle = Promise.withResolvers<void>();
		const h = await createHarness({
			persistSession: true,
			autoTitleSessions: false,
			models: [{ id: "private-model", contextWindow: 450000, maxTokens: 4096 }],
			settings: {
				compaction: { enabled: true, keepRecentTokens: 100, reserveTokens: 10000, reserveScalingEnabled: true },
			},
			extensionFactories: [
				(pi) => {
					pi.on("before_agent_start", async () => {
						if (gate === "final")
							return {
								message: { customType: "private-extra", content: "extra ".repeat(5000), display: false },
							};
					});
				},
			],
		});
		const admission = h.session.externalAdmission;
		const input = { delivery_id: "private-id", text: "private-text", deliverAs: "followUp" as const };
		try {
			const model = h.getModel();
			for (const tokens of [300, 800, gate === "final" ? 431000 : 449804]) {
				h.sessionManager.appendMessage({
					role: "user",
					content: [{ type: "text", text: "history ".repeat(300) }],
					timestamp: Date.now(),
				});
				const reply = fauxAssistantMessage("previous reply");
				h.sessionManager.appendMessage({
					...reply,
					api: model.api,
					model: model.id,
					provider: model.provider,
					usage: { ...reply.usage, input: tokens, totalTokens: tokens },
				});
			}
			h.agent.state.messages = (await h.sessionManager.buildSessionContext()).messages;
			h.setResponses([
				async () => {
					entered.resolve();
					await release.promise;
					return fauxAssistantMessage("private-summary");
				},
				fauxAssistantMessage("private-answer"),
			]);
			h.session.subscribe((event) => {
				if (event.type === "agent_idle" && admission.list().emitted.length > 0) idle.resolve();
			});
			expect(admission.admit(input).kind).toBe("started");
			await entered.promise;
			expect(admission.admit(input).kind).toBe("already_admitted");
			expect(admission.list()).toEqual({ pending: [input.delivery_id], emitted: [] });
			expect(h.eventsOfType("compaction_start").map((e) => e.reason)).toEqual(["pre_prompt"]);
			expect(lines).toContain(`${gate}.summary_history start`);
			expect(lines.some((l) => l.startsWith("persist "))).toBe(false);
			release.resolve();
			await idle.promise;
			expect(admission.list()).toEqual({ pending: [], emitted: [input.delivery_id] });
			expect(h.faux.state.callCount).toBe(2);
			expect(lines.filter((l) => l.endsWith(" start"))).toEqual([
				"pre_prompt start",
				...(gate === "pre_prompt" ? ["pre_prompt.compact start", "pre_prompt.summary_history start"] : []),
				"before_agent_start start",
				"final start",
				...(gate === "final" ? ["final.compact start", "final.summary_history start"] : []),
				"persist start",
			]);
			for (const phase of [
				"pre_prompt",
				"before_agent_start",
				"final",
				`${gate}.compact`,
				`${gate}.summary_history`,
				"persist",
			]) {
				expect(lines.filter((l) => l.startsWith(`${phase} finish `))).toHaveLength(1);
			}
			expect(lines).toHaveLength(12);
			for (const line of lines) expect(line).toMatch(/^[a-z_.]+ (start|finish \d+\.\d{3}ms)$/);
		} finally {
			release.resolve();
			h.cleanup();
		}
	},
);

it("measures an emitted edge behind a busy drain even when a higher priority wake coalesces", async () => {
	const lines = capture();
	let tick = 0;
	vi.spyOn(performance, "now").mockImplementation(() => tick);
	const blocked = Promise.withResolvers<void>();
	const scheduler = new WakeScheduler(
		async (event) => {
			if (event.reason === "inbox") await blocked.promise;
			else tick += 7;
			return { admitted: [] };
		},
		(error) => {
			throw error;
		},
	);
	try {
		const busy = scheduler.request("inbox");
		const emitted = scheduler.request("emitted", ["private-id"]);
		tick += 3;
		const next = scheduler.request("idle");
		blocked.resolve();
		await Promise.all([busy, emitted, next]);
		expect(lines).toEqual([
			"reconcile_wait start",
			"reconcile_wait finish 3.000ms",
			"reconcile_pass start",
			"reconcile_pass finish 7.000ms",
		]);
	} finally {
		blocked.resolve();
		scheduler.dispose();
	}
});

it("closes a cancelled retry wait without logging the provider error or changing callback arguments", async () => {
	const lines = capture();
	let tick = 10;
	vi.spyOn(performance, "now").mockImplementation(() => tick);
	const onRetryScheduled = vi.fn();
	const onRetryFinished = vi.fn();
	await deliveryGate(true, "final", async () => {
		const hooks = observeSummaryRetries({ onRetryScheduled, onRetryFinished });
		await hooks?.onRetryScheduled?.(1, 2, 5000, "private-error");
		tick += 17;
		await hooks?.onRetryFinished?.(false, 1, "private-error");
	});
	expect(onRetryScheduled).toHaveBeenCalledWith(1, 2, 5000, "private-error");
	expect(onRetryFinished).toHaveBeenCalledWith(false, 1, "private-error");
	expect(lines).toEqual([
		"final start",
		"final.retry_wait start",
		"final.retry_wait finish 17.000ms",
		"final finish 17.000ms",
	]);
});

it("does not attribute detached summaries to a finished gate or time ordinary prompts", async () => {
	const lines = capture();
	const later = Promise.withResolvers<void>();
	const summary = () => beginDeliveryOperation("summary_history")?.();
	const detached = await deliveryGate(true, "pre_prompt", async () => ({ done: later.promise.then(summary) }));
	later.resolve();
	await detached.done;
	await deliveryGate(false, "before_agent_start", async () => summary());
	vi.stubEnv("SENPI_DELIVERY_TIMING", "0");
	await deliveryGate(true, "final", async () => summary());
	expect(lines).toEqual(["pre_prompt start", expect.stringMatching(/^pre_prompt finish \d+\.\d{3}ms$/)]);
});
