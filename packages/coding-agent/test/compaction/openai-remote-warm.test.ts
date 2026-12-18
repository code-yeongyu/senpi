import {
	createAssistantMessageEventStream,
	fauxAssistantMessage,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { type CompactionResult, prepareCompaction } from "../../src/core/compaction/index.ts";
import { createEventBus } from "../../src/core/event-bus.ts";
import compactionExtension from "../../src/core/extensions/builtin/compaction/index.ts";
import { RemoteLead } from "../../src/core/extensions/builtin/compaction/remote-warmup.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../src/core/extensions/loader.ts";
import type { ExtensionContext } from "../../src/core/extensions/types.ts";
import { createBeforeAgentStartEvent, createBlockingContext } from "../helpers/blocking-compaction-harness.ts";
import { OPENAI_NATIVE_LEGACY_MODEL } from "./openai-remote-test-models.ts";

const model = {
	...OPENAI_NATIVE_LEGACY_MODEL,
	compat: { supportsRemoteCompactionV2: true },
	contextWindow: 600_000,
};
const registrations: { unregister(): void }[] = [];
afterEach(() => {
	for (const registration of registrations.splice(0)) registration.unregister();
});

function credential(member: string) {
	const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture", chatgpt_account_user_id: member } };
	return { ok: true, apiKey: `test.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.test` };
}

async function setup(subscription = false, failRemote = false) {
	const harness = createBlockingContext({
		model: subscription
			? {
					...model,
					api: "openai-codex-responses",
					provider: "chatgpt-subscription",
					baseUrl: "https://chatgpt.com/backend-api",
					compat: undefined,
				}
			: model,
		usageTokens: 0,
	});
	if (subscription) {
		harness.getApiKeyAndHeaders.mockResolvedValue(credential("first"));
	}
	registrations.push(harness.registration);
	const first = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const finished = Promise.withResolvers<void>();
	const requests: SimpleStreamOptions[] = [];
	const applied: CompactionResult[] = [];
	let tokens = 400_000;
	const ctx: ExtensionContext = {
		...harness.ctx,
		mode: "tui",
		getContextUsage: () => ({ tokens, contextWindow: model.contextWindow, percent: tokens / 6000 }),
		applyCompaction: async (result) => {
			applied.push(result);
			return { applied: true, reason: "ok" };
		},
	};
	const runtime = createExtensionRuntime();
	runtime.getActiveTools = () => [];
	runtime.getAllTools = () => [];
	runtime.getThinkingLevel = () => "off";
	const extension = await loadExtensionFromFactory(
		(pi) =>
			compactionExtension(pi, {
				onSpeculativeJobSettled: () => finished.resolve(),
				streamRunner: (_model, _context, options) => {
					const number = requests.push(options);
					started.resolve();
					return {
						async result() {
							if (number === 1) await first.promise;
							if (failRemote)
								return fauxAssistantMessage("", { stopReason: "error", errorMessage: "remote unavailable" });
							return fauxAssistantMessage({
								type: "providerNative",
								subtype: "compaction",
								raw: { type: "compaction", encrypted_content: `response-${number}` },
							});
						},
					};
				},
			}),
		process.cwd(),
		createEventBus(),
		runtime,
		"<builtin:compaction>",
	);
	async function send(type: string, event: object = {}) {
		const handlers = extension.handlers.get(type);
		if (!handlers?.length) throw new Error(`Missing ${type} handler`);
		let result: unknown;
		for (const handler of handlers) result = await handler({ type, ...event }, ctx);
		return result;
	}
	const prompt = (usage: number) => {
		tokens = usage;
		return send("before_agent_start", createBeforeAgentStartEvent());
	};
	async function core(signal = new AbortController().signal) {
		const branchEntries = await harness.sessionManager.getBranch();
		const preparation = prepareCompaction(branchEntries, ctx.getCompactionSettings());
		if (!preparation) throw new Error("Expected a compactable branch");
		return send("session_before_compact", {
			reason: "threshold",
			requestId: "threshold",
			branchEntries,
			preparation,
			willRetry: false,
			signal,
		});
	}
	function tools(usage: number) {
		tokens = usage;
		return send("turn_end", { outcome: "completed", toolResults: [{ role: "toolResult" }] });
	}
	return { ...harness, ctx, prompt, send, core, tools, first, started, finished, applied, requests };
}

it.each([true, false])(
	"continues in the grace band, then commits the one native request with its original coverage (subscription: %s)",
	async (subscription) => {
		const h = await setup(subscription);
		const through = h.sessionManager.getLeafId();
		await h.prompt(460_000);
		await h.started.promise;
		h.sessionManager.appendMessage({ role: "user", content: "concurrent instruction", timestamp: 4 });
		await h.prompt(481_000);
		expect(h.applied).toEqual([]);
		h.first.resolve();
		await h.finished.promise;
		await h.prompt(490_000);
		expect(h.applied).toMatchObject([
			{
				details: {
					mode: "openai-remote-prefix",
					throughEntryId: through,
					replacementInput: [{ encrypted_content: "response-1" }],
				},
			},
		]);
		expect(h.requests).toHaveLength(1);
	},
);

it("hands a tool-boundary warm request to required compaction without buying a second request", async () => {
	const h = await setup();
	await h.prompt(320_000);
	await h.tools(460_000);
	await h.started.promise;
	h.sessionManager.appendMessage({ role: "user", content: "user update ".repeat(2_000), timestamp: 4 });
	const result = h.core();
	h.first.resolve();
	expect(await result).toMatchObject({
		compaction: { details: { replacementInput: [{ encrypted_content: "response-1" }] } },
	});
	expect(h.requests).toHaveLength(1);
});

it.each(["shutdown", "abort", "switch"] as const)("cancels the outstanding native request on %s", async (action) => {
	const h = await setup();
	await h.prompt(460_000);
	await h.started.promise;
	if (action === "shutdown") await h.send("session_shutdown");
	else if (action === "abort")
		await h.send("message_end", { message: fauxAssistantMessage("", { stopReason: "aborted" }) });
	else {
		Object.defineProperty(h.ctx, "model", { value: { ...model, id: "other" } });
		await h.send("model_select", { previousModel: model });
	}
	h.first.resolve();
	expect(h.requests[0]?.signal?.aborted).toBe(true);
	expect(h.applied).toEqual([]);
});

it.each(["account", "member", "rewind"] as const)("rejects the warm result after %s changes", async (change) => {
	const h = await setup(change === "member");
	await h.prompt(460_000);
	await h.started.promise;
	h.first.resolve();
	await h.finished.promise;
	if (change === "account") {
		h.getApiKeyAndHeaders.mockResolvedValue({ ok: true, apiKey: "other-test-tenant" });
	} else if (change === "member") {
		h.getApiKeyAndHeaders.mockResolvedValue(credential("second"));
	} else {
		const earlier = (await h.sessionManager.getBranch()).at(-2);
		if (!earlier) throw new Error("Missing parent");
		h.sessionManager.branch(earlier.id);
		h.sessionManager.appendMessage({ role: "user", content: "sibling branch", timestamp: 5 });
	}
	await h.prompt(590_000);
	expect(h.applied).toMatchObject([{ details: { replacementInput: [{ encrypted_content: "response-2" }] } }]);
});

it("does not spend a speculative request when disabled", async () => {
	const h = await setup();
	const settings = h.ctx.getCompactionSettings();
	h.ctx.getCompactionSettings = () => ({ ...settings, speculativeEnabled: false });
	await h.prompt(460_000);
	await h.tools(470_000);
	expect(h.getApiKeyAndHeaders).not.toHaveBeenCalled();
});

it("never defers a prompt that needs the response reserve", async () => {
	const h = await setup();
	await h.prompt(460_000);
	await h.started.promise;
	const foreground = h.prompt(576_000);
	h.first.resolve();
	await foreground;
	expect(h.applied).toMatchObject([{ details: { replacementInput: [{ encrypted_content: "response-1" }] } }]);
	expect(h.requests).toHaveLength(1);
});

it("falls back to a local summary without a second remote deadline after a failed warm request", async () => {
	const h = await setup(true, true);
	Object.defineProperty(h.ctx.modelRegistry, "modelRuntime", {
		value: {
			stream: () => {
				const stream = createAssistantMessageEventStream();
				const message = fauxAssistantMessage("<summary>Use the retained instructions.</summary>");
				stream.push({ type: "done", reason: "stop", message });
				stream.end(message);
				return stream;
			},
		},
	});
	await h.prompt(460_000);
	await h.started.promise;
	h.first.resolve();
	await h.finished.promise;
	await h.prompt(590_000);
	expect(h.applied).toMatchObject([{ summary: expect.stringContaining("Use the retained instructions.") }]);
	expect(h.requests).toHaveLength(1);
});

it("scales the next lead with observed token growth and completion time but caps a burst", () => {
	const lead = new RemoteLead();
	const geometry = { thresholdTokens: 480_000, leadTokens: 32_768, reserveTokens: 24_000 };
	expect(lead.tokens(geometry)).toBe(80_000);
	lead.observe(300_000, 1000);
	lead.observe(310_000, 11_000);
	lead.finished(90_000);
	expect(lead.tokens(geometry)).toBe(90_000);
	lead.observe(340_000, 12_000);
	expect(lead.tokens(geometry)).toBe(120_000);
});
