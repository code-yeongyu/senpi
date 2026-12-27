import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { buildAnthropicSubscriptionQueryOptions } from "../../../src/core/extensions/builtin/anthropic-subscription/options.ts";

const directories: string[] = [];

afterEach(() => {
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function model(): Model<Api> {
	return {
		id: "claude-sonnet-4-6",
		name: "claude-sonnet-4-6",
		api: "claude-sdk-oauth",
		provider: "anthropic-subscription",
		baseUrl: "claude-sdk-oauth",
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	};
}

function queryOptions(streamOptions: SimpleStreamOptions) {
	const cwd = mkdtempSync(join(tmpdir(), "senpi-8850-"));
	directories.push(cwd);
	return buildAnthropicSubscriptionQueryOptions({
		model: model(),
		context: { messages: [] },
		cwd,
		providerSettings: {},
		authLane: "ambient",
		streamOptions,
	});
}

describe("senpi#8850 background sessions leave no Claude Code session records", () => {
	it("#given a session that keeps no transcript #when the Claude query options are built #then Claude Code persists no session", () => {
		expect(queryOptions({ ephemeralSession: true }).persistSession).toBe(false);
	});

	it("#given a session that keeps no transcript #when the Claude query options are built #then only its Claude Code names no session (senpi#9755)", () => {
		const variable = "CLAUDE_CODE_DISABLE_TERMINAL_TITLE";
		expect(queryOptions({ ephemeralSession: true }).env?.[variable]).toBe("1");
		expect(queryOptions({}).env?.[variable]).toBeUndefined();
	});

	it("#given a persisted foreground session #when the Claude query options are built #then the SDK keeps its persisted lineage", () => {
		expect(queryOptions({}).persistSession).toBeUndefined();
	});
});
