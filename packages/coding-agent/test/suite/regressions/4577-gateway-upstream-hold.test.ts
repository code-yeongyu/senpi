import type { Api, Model } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { RetryFallbackController } from "../../../src/core/retry-fallback/controller.ts";
import { SelectorCooldowns } from "../../../src/core/retry-fallback/cooldown.ts";
import { modelSwitchMarker } from "../../../src/core/model-switch-marker.ts";
import { createHarness, type Harness } from "../harness.ts";
import { catalogModel } from "../../../../ai/test/catalog-model.ts";

// #4577 (code-yeongyu/oh-my-openagent#11569): one gateway provider routes Claude and GPT to different upstream accounts.
const upstreamBilling =
	"400 Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";
const gatewayBilling = "400 Your credit balance is too low. Please go to Plans & Billing to purchase credits.";
const sessionLimit =
	'429 {"error":{"type":"rate_limit_error","message":"You have hit your session limit; resets 11pm"}}';
const claude = "anthropic/claude-opus-5-5";
const gpt = "gpt-6.1-sol";
const gatewayChain = { [`faux/${claude}`]: [`faux/${gpt}`] };
// The fallback switch note (senpi#6524) follows the prompt in the fallback request; it is not the turn's last message.
const switchNoteText = String(modelSwitchMarker({ from: "a", to: "b", reason: "fallback" }).content).slice(0, 16);

async function bloatTranscript(harness: Harness, tokens: number): Promise<void> {
	for (const text of ["older turn", "recent turn"]) {
		harness.sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: text.repeat(200) }],
			timestamp: 1,
		});
		const response = fauxAssistantMessage("earlier response".repeat(200));
		harness.sessionManager.appendMessage({
			...response,
			provider: "faux",
			model: claude,
			usage: { ...response.usage, input: tokens, totalTokens: tokens },
		});
	}
	harness.session.agent.state.messages = (await harness.sessionManager.buildSessionContext()).messages;
}

type Responder = (
	context: unknown,
	options: unknown,
	state: unknown,
	model: Model<Api>,
) => ReturnType<typeof fauxAssistantMessage>;

/**
 * Answers each request whose last message carries `prompt` from `turns` and every other (summarization)
 * request with `summary`, logging them as T:/S: selectors.
 */
function scripted(
	harness: Harness,
	prompt: string,
	summary: string,
	turns: ReturnType<typeof fauxAssistantMessage>[],
): string[] {
	const requests: string[] = [];
	const respond: Responder = (context, _options, _state, model) => {
		const selector = `${model.provider}/${model.id}`;
		const messages = Reflect.get(Object(context), "messages");
		const last = Array.isArray(messages)
			? messages.findLast((message) => !JSON.stringify(message).includes(switchNoteText))
			: undefined;
		if (!JSON.stringify(last).includes(prompt)) {
			requests.push(`S:${selector}`);
			return fauxAssistantMessage(summary);
		}
		requests.push(`T:${selector}`);
		const next = turns.shift();
		if (!next) throw new Error("unexpected turn");
		return next;
	};
	harness.setResponses(Array.from({ length: 8 }, () => respond));
	return requests;
}

const unique = (requests: string[]): string[] => requests.filter((entry, index) => entry !== requests[index - 1]);

describe("#4577 gateway upstream hold", () => {
	const harnesses: Harness[] = [];
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
	});

	it("serves the turn on the gateway's other upstream when one upstream reports a billing error", async () => {
		// given
		const harness = await createHarness({
			models: [{ id: claude }, { id: gpt }],
			settings: { compaction: { enabled: false }, retry: { enabled: true, fallbackChains: gatewayChain } },
			fallbackNow: () => 0,
		});
		harnesses.push(harness);
		harness.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: upstreamBilling }),
			fauxAssistantMessage("answered through the other upstream"),
		]);

		// when
		await harness.session.prompt("work through the gateway");

		// then
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([claude, gpt]);
		expect(harness.session.model?.id).toBe(gpt);
		expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([{ to: `faux/${gpt}`, limit: "model" }]);
	});

	it.each(["manual", "threshold"] as const)(
		"compacts (%s) on the gateway once it serves again after an account-wide billing hold, and keeps its other rung",
		async (path) => {
			// given an account-wide hold on the gateway, then a turn the same gateway serves (HTTP 200)
			const harness = await createHarness({
				models: [
					{ id: claude, contextWindow: 100_000, maxTokens: 8_000 },
					{ id: gpt, contextWindow: 100_000, maxTokens: 8_000 },
				],
				tools: [],
				settings: { compaction: { keepRecentTokens: 1 }, retry: { enabled: true, fallbackChains: gatewayChain } },
				fallbackNow: () => 0,
			});
			harnesses.push(harness);
			harness.setResponses([
				fauxAssistantMessage("", { stopReason: "error", errorMessage: gatewayBilling }),
				fauxAssistantMessage("served again"),
			]);
			await harness.session.prompt("spend the gateway");
			// A person's turn asks the held gateway again (no reset was stated); an automated wake keeps the hold (senpi#3302).
			await harness.session.prompt("keep going");
			expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([claude, claude]);
			await bloatTranscript(harness, 95_000);
			const requests = scripted(harness, "continue after recovery", "a gateway summary", [
				fauxAssistantMessage("", {
					stopReason: "error",
					errorMessage: '429 {"type":"rate_limit_error","message":"You have hit your Opus weekly limit"}',
				}),
				fauxAssistantMessage("answered on the same-provider rung"),
			]);

			// when
			if (path === "manual") await harness.session.compact();
			await harness.session.prompt("continue after recovery");

			// then the summary ran on the gateway, and the same-provider rung served the next limit
			expect(unique(requests)).toEqual([`S:faux/${claude}`, `T:faux/${claude}`, `T:faux/${gpt}`]);
			expect(
				(await harness.sessionManager.getEntries()).findLast((entry) => entry.type === "compaction"),
			).toMatchObject({
				summary: expect.stringContaining("a gateway summary"),
			});
			expect(harness.session.model?.id).toBe(gpt);
		},
	);
});

function model(provider: string, id: string): Model<Api> {
	return { ...catalogModel("anthropic", "anthropic-messages"), provider, id };
}

function createController(
	models: Model<Api>[],
	chains: Record<string, readonly string[]>,
	start: Model<Api>,
	now: () => number = () => 0,
) {
	let current: { model: Model<Api> } = { model: start };
	const events: unknown[] = [];
	const controller = new RetryFallbackController({
		getSettings: () => ({ modelFallback: true, chains, revertPolicy: "turn" }),
		registry: {
			find: (provider, id) => models.find((entry) => entry.provider === provider && entry.id === id),
			getAll: () => models,
		},
		cooldowns: new SelectorCooldowns(now),
		logger: { debug: () => {}, info: () => {}, warn: () => {} },
		switchModel: async (next) => {
			current = { model: next };
		},
		emit: (event) => events.push(event),
		getCurrentSelector: () => current,
		isAuthAvailable: () => true,
	});
	return { controller, events, current: () => current.model };
}

describe("#4577 hold scope and reconciliation", () => {
	const opus = model("gw", "anthropic/claude-opus-5-5");
	const sonnet = model("gw", "anthropic/claude-sonnet-5");
	const sol = model("gw", "gpt-6.1-sol");
	const gateway = [opus, sonnet, sol];

	it("holds only the failing upstream on a multi-upstream gateway", async () => {
		const { controller, events, current } = createController(
			gateway,
			{ "gw/anthropic/claude-opus-5-5": ["gw/anthropic/claude-sonnet-5", "gw/gpt-6.1-sol"] },
			opus,
		);

		const switched = await controller.tryFallback("billing", { errorMessage: upstreamBilling });

		expect({
			switched,
			to: `${current().provider}/${current().id}`,
			spent: controller.isProviderSpent("gw"),
		}).toEqual({
			switched: true,
			to: "gw/gpt-6.1-sol",
			spent: false,
		});
		expect(events).toMatchObject([{ type: "retry_fallback_applied", to: "gw/gpt-6.1-sol", limit: "model" }]);
	});

	it("keeps an upstream hold through a response from another upstream and clears it on a response from that upstream", () => {
		const { controller } = createController(
			gateway,
			{ "gw/anthropic/claude-opus-5-5": ["gw/anthropic/claude-sonnet-5"] },
			opus,
		);
		controller.noteHealthFailure(opus, undefined, { errorMessage: upstreamBilling });
		const held = controller.canTryFallback();

		controller.noteServed("gw/gpt-6.1-sol");
		const afterOtherUpstream = controller.canTryFallback();
		controller.noteServed("gw/anthropic/claude-opus-5-5");

		expect({ held, afterOtherUpstream, afterSameUpstream: controller.canTryFallback() }).toEqual({
			held: false,
			afterOtherUpstream: false,
			afterSameUpstream: true,
		});
	});

	it("clears an account-wide hold only when that provider serves", () => {
		const primary = model("a", "primary");
		const spare = model("b", "spare");
		const { controller } = createController([primary, spare], {}, primary);
		controller.noteHealthFailure(primary, undefined, { errorMessage: sessionLimit });

		controller.noteServed("b/spare");
		const afterOtherAccount = controller.isProviderSpent("a");
		controller.noteServed("a/primary");

		expect({ afterOtherAccount, afterSameAccount: controller.isProviderSpent("a") }).toEqual({
			afterOtherAccount: true,
			afterSameAccount: false,
		});
	});

	it("keeps the account-wide hold for a vendor-named billing error on a single-upstream provider", () => {
		const first = model("anthropic", "claude-opus-5-5");
		const sibling = model("anthropic", "claude-sonnet-5");
		const { controller } = createController(
			[first, sibling],
			{ "anthropic/claude-opus-5-5": ["anthropic/claude-sonnet-5"] },
			first,
		);

		controller.noteHealthFailure(first, undefined, { errorMessage: upstreamBilling });

		expect({ spent: controller.isProviderSpent("anthropic"), canTry: controller.canTryFallback() }).toEqual({
			spent: true,
			canTry: false,
		});
	});

	it("keeps the account-wide hold for a vendor-named billing error when the provider's other models name no known vendor", () => {
		const custom = model("gw", "custom-deployment");
		const { controller } = createController(
			[opus, custom],
			{ "gw/anthropic/claude-opus-5-5": ["gw/custom-deployment"] },
			opus,
		);

		controller.noteHealthFailure(opus, undefined, { errorMessage: upstreamBilling });

		expect({ spent: controller.isProviderSpent("gw"), canTry: controller.canTryFallback() }).toEqual({
			spent: true,
			canTry: false,
		});
	});

	it("retires the pending family probe when the held family itself serves again", () => {
		const weekly = '429 {"type":"rate_limit_error","message":"You have hit your weekly limit"}';
		const { controller } = createController(
			gateway,
			{ "gw/anthropic/claude-sonnet-5": ["gw/anthropic/claude-opus-5-5"] },
			sonnet,
		);
		controller.noteHealthFailure(opus, undefined, { errorMessage: weekly });
		controller.noteServed("gw/anthropic/claude-opus-5-5");

		controller.noteHealthFailure(sonnet, undefined, { errorMessage: weekly });

		expect({ spent: controller.isProviderSpent("gw"), opusRecovered: controller.canTryFallback() }).toEqual({
			spent: false,
			opusRecovered: true,
		});
	});
});

// #9065: a gateway's fallback chain can start with several models on the same upstream.
describe("#9065 unnamed gateway limits", () => {
	const first = "gpt-6.2-sol";
	const sibling = "gpt-6.3-astra";
	const weekly = '429 {"type":"rate_limit_error","message":"Weekly usage limit reached."}';
	const hard = '429 {"type":"usage_limit_reached","message":"Usage limit has been reached."}';
	const sonnet = "anthropic/claude-sonnet-5";
	const harnesses: Harness[] = [];
	afterEach(async () => {
		for (const harness of harnesses.splice(0)) await harness.cleanup();
	});

	async function run(chain: string[], ...limits: (string | ReturnType<typeof fauxAssistantMessage>)[]) {
		const harness = await createHarness({
			models: chain.map((id) => ({ id, reasoning: true })),
			settings: {
				compaction: { enabled: false },
				retry: {
					enabled: true,
					maxRetries: 0,
					fallbackChains: { [`faux/${chain[0]}`]: chain.slice(1).map((id) => `faux/${id}:high`) },
				},
			},
			fallbackNow: () => 0,
		});
		harnesses.push(harness);
		harness.setResponses([
			...limits.map((limit) =>
				typeof limit === "string" ? fauxAssistantMessage("", { stopReason: "error", errorMessage: limit }) : limit,
			),
			fauxAssistantMessage("served"),
		]);
		await harness.session.prompt("use the next healthy upstream");
		return harness;
	}

	it.each([
		{ chain: [first, sibling, claude], failure: weekly },
		{ chain: [first, sibling, claude], failure: hard },
		{ chain: [claude, sonnet, first], failure: weekly },
	])("skips the spent upstream in $chain on $failure", async ({ chain, failure }) => {
		const harness = await run(chain, failure);
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([chain[0], chain[2]]);
		expect(harness.eventsOfType("retry_fallback_applied")).toMatchObject([
			{ to: `faux/${chain[2]}`, limit: "model" },
		]);
		const failureMessage = harness.eventsOfType("message_end").find((event) => event.message.role === "assistant");
		expect(failureMessage?.message).toMatchObject({ errorCause: { type: "usage_limit", scope: "model" } });
		expect(harness.eventsOfType("auto_retry_start").map((event) => event.errorMessage)).toEqual([
			expect.not.stringMatching(/account|\{\s*"/i),
		]);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([true, false]);
	});

	it.each([
		gatewayBilling,
		sessionLimit,
		"Account-wide weekly usage limit reached.",
		"Shared weekly usage limit reached.",
		"OpenAI and Anthropic usage limit reached.",
		"Anthropic usage limit reached.",
	])("stops on shared or conflicting evidence: %s", async (failure) => {
		const harness = await run([first, sibling, claude], failure);
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([first]);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([false]);
	});

	it.each([
		{ scope: "account", expected: [first] },
		{ scope: "model", expected: [first, sibling] },
	] as const)("trusts a structured $scope limit over ambiguous gateway prose", async ({ scope, expected }) => {
		const harness = await run([first, sibling, claude], {
			...fauxAssistantMessage("", { stopReason: "error", errorMessage: weekly }),
			errorCause: { type: "usage_limit", scope },
		});
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual(expected);
		const failure = harness.eventsOfType("message_end").find((event) => event.message.role === "assistant");
		expect(failure?.message).toMatchObject({
			errorCause: { type: "usage_limit", scope },
			errorMessage: expect.not.stringContaining("429 {"),
		});
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual(
			scope === "account" ? [false] : [true, false],
		);
	});

	it("keeps a transient 429 on the ordinary fallback walk", async () => {
		const harness = await run(
			[first, sibling, claude],
			'429 {"type":"rate_limit_error","message":"Too many requests"}',
		);
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([first, sibling]);
		expect(harness.eventsOfType("usage_limit_scope_probe")).toEqual([]);
	});

	it("counts the original upstream when all subsequent rungs belong to another one", async () => {
		const harness = await run([first, claude, sonnet], weekly, weekly);
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([first, claude]);
		expect(harness.eventsOfType("usage_limit_scope_probe")).toMatchObject([
			{ heldFamily: "openai", probeFamily: "anthropic", outcome: "widened" },
		]);
	});

	it("widens a family-only gateway walk to its upstream, not to the entire catalog", async () => {
		const opus = model("gw", claude);
		const next = model("gw", sonnet);
		const sol = model("gw", first);
		const { controller } = createController([opus, next, sol], { [`gw/${claude}`]: [`gw/${sonnet}`] }, opus);
		expect(await controller.tryFallback("transient", { errorMessage: weekly })).toBe(true);
		controller.noteHealthFailure(next, undefined, { errorMessage: weekly });
		expect([controller.isProviderSpent("gw"), controller.isSpent(opus), controller.isSpent(sol)]).toEqual([
			false,
			true,
			false,
		]);
		controller.noteHealthFailure(sol, undefined, { errorMessage: weekly });
		expect(controller.isProviderSpent("gw")).toBe(true);
	});

	it("stops after two distinct unnamed upstream limits, without retrying an unclassified route", async () => {
		const harness = await run([first, sibling, "custom-deployment", claude], weekly, hard);
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([first, claude]);
		expect(harness.eventsOfType("agent_end").map((event) => event.willRetry)).toEqual([true, false]);
	});

	it("probes one other family on a single upstream, not another GPT revision", async () => {
		const harness = await run([first, sibling, "o3", "codex"], weekly, weekly);
		expect(harness.faux.getCallLog().map((call) => call.modelId)).toEqual([first, "o3"]);
		expect(harness.eventsOfType("usage_limit_scope_probe")).toMatchObject([
			{ heldFamily: "gpt", probeFamily: "o3", outcome: "widened" },
		]);
	});

	it("does not widen on repeated observations of one vendor, only a second live unnamed one", () => {
		const sol = model("gw", first);
		const astra = model("gw", sibling);
		const opus = model("gw", claude);
		const { controller } = createController([sol, astra, opus], {}, sol);
		controller.noteHealthFailure(sol, undefined, { errorMessage: weekly });
		controller.noteHealthFailure(astra, undefined, { errorMessage: hard });
		expect([controller.isProviderSpent("gw"), controller.isSpent(sol), controller.isSpent(opus)]).toEqual([
			false,
			true,
			false,
		]);
		controller.noteHealthFailure(opus, undefined, { errorMessage: weekly });
		expect(controller.isProviderSpent("gw")).toBe(true);
	});

	it.each(["served", "expired", "reauthorized", "named"])("excludes %s evidence from gateway widening", (reason) => {
		let now = 0;
		const sol = model("gw", first);
		const opus = model("gw", claude);
		const { controller } = createController([sol, opus], {}, sol, () => now);
		controller.noteHealthFailure(sol, undefined, {
			errorMessage: reason === "named" ? "OpenAI usage limit reached." : hard,
			retryAfterMs: 100,
		});
		if (reason === "served") controller.noteServed(`gw/${first}`);
		if (reason === "expired") now = 101;
		if (reason === "reauthorized") controller.noteProviderAccountsChanged("gw");
		controller.noteHealthFailure(opus, undefined, { errorMessage: hard });
		expect([controller.isProviderSpent("gw"), controller.isSpent(sol), controller.isSpent(opus)]).toEqual([
			false,
			reason === "named",
			true,
		]);
	});
});
