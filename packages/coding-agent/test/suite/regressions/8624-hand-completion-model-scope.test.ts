// senpi#8624: a hand answers `ctx.scopedModels` with the brain session's model scope, which the brain sends with each
// call, so eval completion()'s smol and slow tiers pick on a hand exactly as they do on the brain (senpi#8621). A hand
// that never received a scope keeps refusing the member: an unknown scope is never read as "every model is usable".
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent, ToolHost } from "@earendil-works/pi-agent-core";
import type { Api, AssistantMessage, Model, ToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createCompletionHandler } from "../../../../senpi-codemode/src/completion/handler.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../src/core/extensions/types.ts";
import { noOpUIContext } from "../../../src/core/extensions/runner.ts";
import type { ScopedModel } from "../../../src/core/model-resolver.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHandSelection, type HandRow } from "../../../src/modes/headless/hand-selection.ts";
import {
	cleanupHands,
	type HandDirs,
	handDirs,
	openLink,
	remoteHost,
	startHand,
	toolCall,
} from "../../hand/remote-hand-fixture.ts";

const ROW: HandRow = { device: "dev-scope", label: "Studio", platform: "linux", reachable: true };
const PROVIDER = "scope-fixture";
/** The hand's catalogue, by prompt cost: smol picks the cheapest usable model, slow the costliest. */
const COSTS = { cheap: 1, low: 5, high: 50, pro: 100 } as const;
type ModelId = keyof typeof COSTS;

function model(id: string, provider = PROVIDER): Model<Api> {
	return {
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "https://example.invalid/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: COSTS[id as ModelId] ?? 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 8192,
		maxTokens: 1024,
	};
}

function writeHandCatalogue(dirs: HandDirs): void {
	mkdirSync(dirs.agentDir, { recursive: true });
	const models = Object.keys(COSTS).map((id) => {
		const { provider: _provider, api: _api, baseUrl: _baseUrl, ...rest } = model(id);
		return rest;
	});
	writeFileSync(
		join(dirs.agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[PROVIDER]: {
					baseUrl: "https://example.invalid/v1",
					api: "openai-completions",
					apiKey: "fixture-key",
					models,
				},
			},
		}),
	);
}

const answer = (requested: Model<Api>): AssistantMessage => ({
	role: "assistant",
	api: requested.api,
	provider: requested.provider,
	model: requested.id,
	timestamp: 1,
	content: [{ type: "text", text: "ok" }],
	stopReason: "stop",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
});

const probed: ExtensionContext[] = [];

function scopeProbe(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "scope_probe",
		label: "Scope probe",
		description: "Reports the model scope and the model a completion tier picks.",
		parameters: Type.Object({ tier: Type.String() }),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			probed.push(ctx);
			const scope = ctx.scopedModels.map((entry) => `${entry.model.provider}/${entry.model.id}`);
			const completion = await createCompletionHandler(async (requested) => answer(requested))(ctx)({
				prompt: "hi",
				model: params.tier,
			});
			return {
				content: [{ type: "text", text: JSON.stringify({ scope, picked: completion.details.model }) }],
				details: {},
			};
		},
	});
}

async function brainOnHand(name: string, scopedModels: readonly ScopedModel[]) {
	const dirs = await handDirs(name);
	writeHandCatalogue(dirs);
	const selection = createHandSelection({
		list: () => [ROW],
		link: () => {
			const link = openLink();
			startHand(link, dirs, [scopeProbe]);
			return { transport: link.brain, placement: "split-local" };
		},
	});
	const session = {
		agent: {
			toolHost: undefined as ToolHost | undefined,
			subscribe: (_listener: Parameters<Agent["subscribe"]>[0]) => () => {},
		},
		isStreaming: false,
		sessionManager: SessionManager.inMemory(dirs.cwd),
		promptSurface: "terminal" as const,
		rendersHtmlInline: false,
		scopedModels,
		extensionRunner: { getUIContext: () => noOpUIContext },
	};
	expect(selection.select(`s-${name}`, session, ROW.device)).toEqual({ ok: true });
	const scopeId = `scope-${crypto.randomUUID()}`;
	const run = async (calls: ToolCall[]): Promise<string[]> => {
		const host = session.agent.toolHost;
		if (host === undefined) throw new Error("the hand selection installed no ToolHost");
		const { messages } = await host.execute(
			{ scope: { id: scopeId, root: dirs.cwd }, calls, mode: "sequential" },
			{ emit: () => {} },
		);
		return messages.map((message) => message.content.map((part) => (part.type === "text" ? part.text : "")).join(""));
	};
	return { session, run };
}

const probe = (id: string, tier: "smol" | "slow") => toolCall(id, "scope_probe", { tier });
const report = (text: string | undefined): { scope: string[]; picked: string } => JSON.parse(text ?? "");

afterEach(async () => {
	probed.length = 0;
	await cleanupHands();
});

describe("senpi#8624: completion() tiers on a hand follow the brain session's model scope", () => {
	it("picks smol and slow among the brain's scoped models", async () => {
		const { run } = await brainOnHand("scoped", [{ model: model("low") }, { model: model("high") }]);

		const [smol, slow] = (await run([probe("c1", "smol"), probe("c2", "slow")])).map(report);

		expect(smol).toEqual({ scope: [`${PROVIDER}/low`, `${PROVIDER}/high`], picked: `${PROVIDER}/low` });
		expect(slow?.picked).toBe(`${PROVIDER}/high`);
	});

	it("picks among every model with credentials when the brain has no scope", async () => {
		const { run } = await brainOnHand("unscoped", []);

		const [smol, slow] = (await run([probe("c1", "smol"), probe("c2", "slow")])).map(report);

		expect(smol).toEqual({ scope: [], picked: `${PROVIDER}/cheap` });
		expect(slow?.picked).toBe(`${PROVIDER}/pro`);
	});

	it("follows a scope change on the brain from the next call on", async () => {
		const { session, run } = await brainOnHand("changed", [{ model: model("low") }, { model: model("high") }]);
		expect(report((await run([probe("c1", "smol")]))[0]).picked).toBe(`${PROVIDER}/low`);

		session.scopedModels = [{ model: model("high") }];

		expect(report((await run([probe("c2", "smol")]))[0])).toEqual({
			scope: [`${PROVIDER}/high`],
			picked: `${PROVIDER}/high`,
		});
	});

	it("fails the tier, never falls back outside the scope, when the hand has no scoped model", async () => {
		const { run } = await brainOnHand("unusable", [{ model: model("elsewhere", "brain-only") }]);

		const [text] = await run([probe("c1", "smol")]);

		expect(text).toContain(
			'could not resolve the "smol" model tier: no available model is in this session\'s model scope',
		);
	});

	it("keeps the brain's scope after the call that carried it ended", async () => {
		const { run } = await brainOnHand("retained", [{ model: model("pro") }]);
		await run([probe("c1", "slow")]);

		expect(probed[0]?.scopedModels.map((entry) => entry.model.id)).toEqual(["pro"]);
	});

	it("refuses the scope on a hand whose brain sent none, as it did before senpi#8624", async () => {
		const dirs = await handDirs("no-scope-sent");
		writeHandCatalogue(dirs);
		const link = openLink();
		startHand(link, dirs, [scopeProbe]);
		const { messages } = await remoteHost(link).execute(
			{
				scope: { id: `scope-${crypto.randomUUID()}`, root: dirs.cwd },
				calls: [probe("c1", "smol")],
				mode: "sequential",
			},
			{ emit: () => {} },
		);

		expect(messages[0]?.isError).toBe(true);
		expect(messages[0]?.content).toEqual([
			{ type: "text", text: expect.stringContaining("scopedModels is loop-side and not bound") },
		]);
	});
});
