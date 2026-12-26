import { arch, platform, release } from "node:os";
import { afterEach, describe, expect, test } from "vitest";
import { resetWireIdentityForTests, setWireIdentity } from "../../ai/src/wire-identity.ts";
import {
	createOpenAiRemoteCompactionHeaders,
	type OpenAiRemoteCompactionModel,
} from "../src/core/extensions/builtin/compaction/openai-remote-model.ts";

const OS_SUFFIX = `(${platform()} ${release()}; ${arch()})`;

const codexModel = {
	id: "gpt-5.2-codex",
	name: "GPT-5.2 Codex",
	api: "openai-codex-responses",
	provider: "chatgpt-subscription",
	baseUrl: "https://chatgpt.com/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200000,
	maxTokens: 64000,
} as OpenAiRemoteCompactionModel;

describe("createOpenAiRemoteCompactionHeaders wire identity", () => {
	afterEach(() => {
		resetWireIdentityForTests();
	});

	test("uses the configured wire identity for originator and user-agent", () => {
		setWireIdentity("omo");
		const headers = createOpenAiRemoteCompactionHeaders(codexModel, { apiKey: "token-123" });
		expect(headers?.get("originator")).toBe("omo");
		expect(headers?.get("user-agent")).toBe(`omo ${OS_SUFFIX}`);
	});

	test("defaults to senpi", () => {
		const headers = createOpenAiRemoteCompactionHeaders(codexModel, { apiKey: "token-123" });
		expect(headers?.get("originator")).toBe("senpi");
		expect(headers?.get("user-agent")).toBe(`senpi ${OS_SUFFIX}`);
	});
});
