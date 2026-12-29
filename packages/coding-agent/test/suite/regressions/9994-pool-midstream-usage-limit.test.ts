// senpi#9994: a mid-stream account usage limit on one pooled login retires the partial answer and
// replays the turn on the next usable login, instead of ending the turn while another login can serve.
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { PooledCredential } from "@earendil-works/pi-ai/auth/pool/slots";
import { afterEach, describe, expect, it, vi } from "vitest";
import { lazyStream } from "../../../../ai/src/api/lazy.ts";
import { AgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { streamWithCredentialRotation } from "../../../src/core/credential-pool/rotation-stream.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";
import type { PoolState } from "../../../src/core/egress/pool-state.ts";
import { TURN_RETRY_SUPPRESSION_PREFIX } from "../../../src/core/turn-retry-eligibility.ts";
import { runPrintMode } from "../../../src/modes/print-mode.ts";
import { createHarness, type Harness, type HarnessOptions } from "../harness.ts";

const outputGuard = vi.hoisted((): { stdout: string[] } => ({ stdout: [] }));

vi.mock("../../../src/core/output-guard.ts", () => ({
	flushRawStdout: vi.fn(async () => {}),
	waitForRawStdoutBackpressure: vi.fn(async () => {}),
	writeRawStdout: vi.fn((text: string) => {
		outputGuard.stdout.push(text);
	}),
}));

const LIMIT = "You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min.";
const PARTIAL = "partial from alpha ";
const START = Date.UTC(2026, 11, 29, 0, 0);

type AttemptContext = { readonly model: string; readonly slot: string; readonly attempts: readonly string[] };

function partialFailure(
	partial: string,
	overrides: Partial<AssistantMessage> = {},
	errorMessage = LIMIT,
): AsyncGenerator<AssistantMessageEvent> {
	const empty = fauxAssistantMessage("", { stopReason: "error", errorMessage });
	const streaming: AssistantMessage = { ...empty, content: [{ type: "text", text: partial }], ...overrides };
	return (async function* () {
		yield { type: "start", partial: { ...empty, content: [] } };
		yield { type: "text_delta", contentIndex: 0, delta: partial, partial: streaming };
		yield { type: "error", reason: "error", error: { ...streaming, stopReason: "error", errorMessage } };
	})();
}

function serving(slot: string): AsyncGenerator<AssistantMessageEvent> {
	return (async function* () {
		yield { type: "done", reason: "stop", message: fauxAssistantMessage(`served by ${slot}`) };
	})();
}

const harnesses: Harness[] = [];

afterEach(async () => {
	for (const harness of harnesses.splice(0)) await harness.cleanup();
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function pooledSession(options: {
	accounts?: readonly string[];
	settings?: HarnessOptions["settings"];
	repository?: PoolState;
	attempt: (context: AttemptContext) => AsyncIterable<AssistantMessageEvent>;
}) {
	const harness = await createHarness({
		models: [{ id: "primary" }, { id: "fallback" }],
		fallbackNow: () => Date.now(),
		fallbackWallNow: () => Date.now(),
		settings: { retry: { enabled: true }, compaction: { enabled: false }, ...options.settings },
	});
	harnesses.push(harness);
	const provider = harness.getModel().provider;
	const names = options.accounts ?? ["alpha", "beta"];
	const credential: PooledCredential = {
		type: "api_key",
		key: `${names[0]}-key`,
		accounts: names.map((name) => ({ name, key: `${name}-key`, source: "login" })),
		order: [...names],
	};
	await harness.authStorage.modify(provider, async () => credential);
	const repository =
		options.repository ?? new CredentialSlotRepository(join(harness.tempDir, "credential-pool-state.json"));
	const attempts: string[] = [];
	const fallbackAttempts: string[] = [];
	harness.agent.streamFunction = (model) => {
		if (model.provider !== provider) {
			fallbackAttempts.push(`${model.provider}/${model.id}`);
			return lazyStream(model, async () => serving("the fallback"));
		}
		return lazyStream(model, async () =>
			streamWithCredentialRotation({
				sources: {
					providerId: provider,
					credential,
					env: () => undefined,
					repository,
					policy: { accountStrategy: "fill-first" },
				},
				affinityKey: harness.session.sessionId,
				modelId: model.id,
				runAttempt: (slot) => {
					attempts.push(`${model.provider}/${model.id}:${slot.name}`);
					return options.attempt({ model: `${model.provider}/${model.id}`, slot: slot.name, attempts });
				},
			}),
		);
	};
	return { harness, provider, credential, repository, attempts, fallbackAttempts };
}

function failFirstAttempt() {
	let pending = true;
	return ({ model, slot }: AttemptContext): AsyncIterable<AssistantMessageEvent> => {
		if (model === "faux/primary" && slot === "alpha" && pending) {
			pending = false;
			return partialFailure(PARTIAL);
		}
		return serving(slot);
	};
}

describe("senpi#9994 mid-stream account usage limit in a credential pool", () => {
	it("retires the partial and continues on the next usable login when one login is blocked mid-answer", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(START);
		const { harness, attempts, provider, repository } = await pooledSession({ attempt: failFirstAttempt() });

		await harness.session.prompt("explain the thing");

		expect(attempts).toEqual(["faux/primary:alpha", "faux/primary:beta"]);
		const active = await harness.sessionManager.buildSessionContext();
		const rendered = JSON.stringify([harness.session.messages, active.messages]);
		expect(rendered).not.toContain(PARTIAL.trim());
		expect(rendered).toContain("served by beta");
		expect(harness.eventsOfType("retry_fallback_unavailable")).toHaveLength(0);
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(0);
		const state = await repository.listSlots(provider, "stored");
		expect(state.alpha?.blockReason).toBe("rate_limit");
		expect(state.alpha?.blockedUntil).toBeGreaterThan(START + 100 * 60_000);
		expect(state.beta?.blockReason).toBeUndefined();
	});

	it("exits 0 in print mode with only the sibling's answer and no switch-provider notice", async () => {
		const { harness, attempts } = await pooledSession({ attempt: failFirstAttempt() });
		const runtime = new AgentSessionRuntime(
			harness.session,
			{
				cwd: harness.tempDir,
				agentDir: harness.session.agentDir,
				authStorage: harness.authStorage,
				modelRegistry: harness.modelRegistry,
				modelRuntime: harness.session.modelRuntime,
				settingsManager: harness.settingsManager,
				resourceLoader: harness.session.resourceLoader,
				diagnostics: [],
			},
			async () => {
				throw new Error("This fixture does not replace sessions");
			},
		);
		const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
		outputGuard.stdout = [];

		const exitCode = await runPrintMode(runtime, { mode: "text", initialMessage: "explain the thing" });

		expect(exitCode).toBe(0);
		expect(attempts).toEqual(["faux/primary:alpha", "faux/primary:beta"]);
		expect(outputGuard.stdout.join("").trim()).toBe("served by beta");
		const errors = stderr.mock.calls.flat().join("\n");
		expect(errors).not.toContain("Switch to another provider");
		expect(errors).not.toContain("Model fallback unavailable");
	});

	it("recovers on the free login instead of walking a configured fallback chain", async () => {
		const primarySelector = "faux/primary";
		const { harness, attempts } = await pooledSession({
			settings: { retry: { enabled: true, fallbackChains: { [primarySelector]: ["faux/fallback"] } } },
			attempt: failFirstAttempt(),
		});

		await harness.session.prompt("explain the thing");

		expect(attempts).toEqual(["faux/primary:alpha", "faux/primary:beta"]);
		expect(harness.eventsOfType("retry_fallback_applied")).toHaveLength(0);
		expect(harness.eventsOfType("retry_fallback_unavailable")).toHaveLength(0);
		expect(harness.session.model?.id).toBe("primary");
	});

	it("walks the fallback chain only after every pooled login is blocked", async () => {
		const { harness, attempts, fallbackAttempts } = await pooledSession({
			settings: { retry: { enabled: true, fallbackChains: { "faux/primary": ["other/primary"] } } },
			attempt: ({ model, slot }) => (model === "faux/primary" ? partialFailure(`partial ${slot} `) : serving(slot)),
		});
		harness.modelRegistry.registerProvider("other", {
			api: harness.faux.api,
			apiKey: "faux-key",
			baseUrl: harness.getModel().baseUrl,
			models: harness.faux.models,
		});

		await harness.session.prompt("explain the thing");

		expect(attempts.slice(0, 2)).toEqual(["faux/primary:alpha", "faux/primary:beta"]);
		const applied = harness.eventsOfType("retry_fallback_applied");
		expect(applied).toHaveLength(1);
		expect(applied[0]?.to).toBe("other/primary");
		expect(fallbackAttempts).toEqual(["other/primary"]);
		const last = harness.session.messages.at(-1);
		expect(last?.role === "assistant" ? JSON.stringify(last.content) : "").toContain("served by the fallback");
	});

	it("keeps today's usage-limit error and all-blocked refusal once every login is blocked", async () => {
		const { harness, attempts, provider, repository } = await pooledSession({
			attempt: ({ slot }) => partialFailure(`partial ${slot} `),
		});

		await harness.session.prompt("first");

		expect(attempts).toEqual(["faux/primary:alpha", "faux/primary:beta"]);
		const last = harness.session.messages.at(-1);
		expect(last?.role).toBe("assistant");
		expect(last?.role === "assistant" ? last.errorMessage : undefined).toContain("usage limit");
		expect(harness.eventsOfType("retry_fallback_unavailable")).toHaveLength(1);
		const state = await repository.listSlots(provider, "stored");
		expect(state.alpha?.blockReason).toBe("rate_limit");
		expect(state.beta?.blockReason).toBe("rate_limit");

		await harness.session.prompt("second");
		const refusal = harness.session.messages.at(-1);
		expect(refusal?.role).toBe("assistant");
		const refusalText = refusal?.role === "assistant" ? (refusal.errorMessage ?? "") : "";
		expect(refusalText).toContain("No credential slots available");
		expect(refusalText).toContain("Wait until");
		expect(refusalText).toMatch(/\/account faux reset /);
		expect(attempts).toEqual(["faux/primary:alpha", "faux/primary:beta"]);
	});

	it("never replays a response whose replay is suppressed by the turn-retry prefix", async () => {
		const { harness, attempts } = await pooledSession({
			attempt: () => partialFailure(PARTIAL, {}, `${TURN_RETRY_SUPPRESSION_PREFIX}${LIMIT}`),
		});

		await harness.session.prompt("explain the thing");

		expect(attempts).toEqual(["faux/primary:alpha"]);
		const last = harness.session.messages.at(-1);
		expect(last?.role === "assistant" ? last.errorMessage : undefined).toContain(TURN_RETRY_SUPPRESSION_PREFIX);
	});

	it("never replays a failed response that already streamed a tool call", async () => {
		const { harness, attempts } = await pooledSession({
			attempt: () =>
				partialFailure(PARTIAL, {
					content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "x" } }],
				}),
		});

		await harness.session.prompt("explain the thing");

		expect(attempts).toEqual(["faux/primary:alpha"]);
	});

	it("caps pool retries to the usable logins a failure reported when the health write never lands", async () => {
		const repository: PoolState = {
			listSlots: async () => ({}),
			mutateSlotState: async () => undefined,
			storedSlotRevisions: async () => ({ account: "a".repeat(64), material: "b".repeat(64) }),
			envCredentialRevision: async () => "c".repeat(64),
		};
		const { harness, attempts } = await pooledSession({
			repository,
			attempt: () => partialFailure(PARTIAL),
		});

		await harness.session.prompt("explain the thing");

		expect(attempts).toEqual(["faux/primary:alpha", "faux/primary:alpha"]);
		const last = harness.session.messages.at(-1);
		expect(last?.role === "assistant" ? last.errorMessage : undefined).toContain("usage limit");
	});
});
