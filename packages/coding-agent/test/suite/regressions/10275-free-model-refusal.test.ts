/**
 * senpi#10275: OpenCode refuses its free models outside OpenCode with a 429 and a long retry-after. That is a verdict on
 * the model, so the account stays usable for the next request. A used-up allowance still blocks it.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage, AssistantMessageEvent } from "@earendil-works/pi-ai";
import type { PooledCredential } from "@earendil-works/pi-ai/auth/pool/slots";
import { afterEach, beforeEach, expect, it } from "vitest";
import { streamWithCredentialRotation } from "../../../src/core/credential-pool/rotation-stream.ts";
import { CredentialSlotRepository } from "../../../src/core/credential-pool/state-store.ts";

const START = Date.UTC(2027, 0, 2, 0, 0, 0);
const limit = (message: string) =>
	`429: {"type":"FreeUsageLimitError","message":"${message}"} (retry-after-ms: 4011000)`;
const REFUSED = limit(
	"Free usage limit reached. Free models work in OpenCode (https://opencode.ai); subscribe to OpenCode Go to keep going: https://opencode.ai/go",
);
const USED_UP = limit("Free usage limit reached.");
const MONTHLY = '429: {"type":"GoUsageLimitError","message":"Monthly usage limit reached"} (retry-after-ms: 4011000)';
const THROTTLED = "429: Too many requests (retry-after-ms: 4011000)";

const ACCOUNT: PooledCredential = {
	type: "oauth",
	access: "managed",
	refresh: "managed",
	expires: START + 24 * 60 * 60_000,
	accounts: [{ name: "example", access: "example-access", refresh: "example-refresh", source: "login" }],
};

let dir: string;
let repository: CredentialSlotRepository;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "10275-"));
	repository = new CredentialSlotRepository(join(dir, "credential-pool-state.json"));
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function message(errorMessage?: string): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "opencode",
		model: "test",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: errorMessage === undefined ? "stop" : "error",
		...(errorMessage === undefined ? {} : { errorMessage }),
		timestamp: START,
	};
}

async function* reply(errorText: string | undefined): AsyncGenerator<AssistantMessageEvent> {
	if (errorText !== undefined) {
		yield { type: "error", reason: "error", error: message(errorText) };
		return;
	}
	yield { type: "start", partial: message() };
	yield { type: "done", reason: "stop", message: message() };
}

/** One request; returns what the person sees: the provider's or the pool's error text, or "served". */
async function request(modelId: string, sent: string[], answer?: string): Promise<string> {
	const stream = streamWithCredentialRotation({
		sources: {
			providerId: "opencode",
			credential: ACCOUNT,
			env: () => undefined,
			repository,
			policy: { affinity: false },
			now: () => START,
		},
		modelId,
		runAttempt: () => {
			sent.push(modelId);
			return reply(answer);
		},
	});
	try {
		for await (const event of stream) {
			if (event.type === "error") return event.error.errorMessage ?? "";
			if (event.type === "done") return "served";
		}
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "ended without an answer";
}

it("keeps the account usable after a free model was refused, and shows the provider's own words", async () => {
	const sent: string[] = [];

	const shown = await request("free-model", sent, REFUSED);

	expect(shown).toContain("Free models work in OpenCode");
	expect(shown).not.toContain("No credential slots available");
	expect(await request("paid-model", sent)).toBe("served");
	expect(sent).toEqual(["free-model", "paid-model"]);
});

it.each([
	["a used-up free allowance", USED_UP],
	["a monthly limit", MONTHLY],
	["an ordinary rate limit", THROTTLED],
])("still holds the account after %s", async (_name, answer) => {
	const sent: string[] = [];

	await request("first-model", sent, answer);

	expect(await request("second-model", sent)).toContain("No credential slots available");
	expect(sent).toEqual(["first-model"]);
});
