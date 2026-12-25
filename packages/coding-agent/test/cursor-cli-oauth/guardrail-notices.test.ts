import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	type AssistantMessageEventStream,
	type Api,
	InMemoryCredentialStore,
	type Model,
	normalizeContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	addAccount,
	type CursorCliAccountSlot,
	emptyCredential,
} from "../../src/core/extensions/builtin/cursor-cli-oauth/accounts.ts";
import {
	CURSOR_CLI_OAUTH_PROVIDER_ID,
	registerCursorCliOauthExtension,
} from "../../src/core/extensions/builtin/cursor-cli-oauth/index.ts";
import type { CursorCliOauthProviderSettings } from "../../src/core/extensions/builtin/cursor-cli-oauth/settings.ts";
import type { ExtensionAPI } from "../../src/core/extensions/types.ts";
import type { ProviderConfigInput } from "../../src/core/provider-composer.ts";

const TEST_DIRECTORY = dirname(fileURLToPath(import.meta.url));
const FIXTURE = resolve(TEST_DIRECTORY, "../fixtures/fake-cursor-agent.mjs");
const NOW = 1_787_000_000_000;
const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "cursor-cli-guardrail-"));
	temporaryDirectories.push(directory);
	return directory;
}

function account(name: string): CursorCliAccountSlot {
	return {
		name,
		access: `access-${name}`,
		refresh: `refresh-${name}`,
		expires: Date.now() + 3_600_000,
		source: "login",
	};
}

async function makeStore(): Promise<InMemoryCredentialStore> {
	const store = new InMemoryCredentialStore();
	await store.modify(CURSOR_CLI_OAUTH_PROVIDER_ID, async () => addAccount(emptyCredential(), account("alpha")));
	return store;
}

function fixtureExecutable(directory: string): string {
	const copiedFixture = join(directory, "fake-cursor-agent.mjs");
	const executable = join(directory, "cursor-agent");
	const dump = join(directory, "invocation.json");
	copyFileSync(FIXTURE, copiedFixture);
	writeFileSync(
		executable,
		`#!/bin/sh\nFAKE_CURSOR_ARGV_DUMP=${JSON.stringify(dump)} FAKE_CURSOR_SCENARIO=happy exec ${JSON.stringify(process.execPath)} ${JSON.stringify(copiedFixture)} "$@"\n`,
		{ mode: 0o700 },
	);
	chmodSync(executable, 0o700);
	return executable;
}

function settings(executablePath: string): CursorCliOauthProviderSettings {
	return {
		enabled: true,
		explicitlyDisabled: false,
		executablePath,
		forceExecution: false,
		noApprovalAcknowledgedAt: undefined,
		executionMode: "agent",
		resumeMode: "auto",
		pinnedAccount: undefined,
		contextRecapOnModelSwitch: true,
		modelCatalogTtlHours: 24,
		sandboxMode: undefined,
		denyCommands: [],
	};
}

const model: Model<Api> = {
	id: "fake-cursor-model",
	name: "Fake Cursor Model",
	api: CURSOR_CLI_OAUTH_PROVIDER_ID,
	provider: CURSOR_CLI_OAUTH_PROVIDER_ID,
	baseUrl: CURSOR_CLI_OAUTH_PROVIDER_ID,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 64_000,
};

function captureConfig(store: InMemoryCredentialStore, executablePath: string): ProviderConfigInput {
	let captured: ProviderConfigInput | undefined;
	const pi = {
		registerProvider: (_name: string, config: ProviderConfigInput) => {
			captured = config;
		},
		registerCommand: () => {},
		registerFlag: () => {},
		getFlag: () => undefined,
		on: () => {},
	} as unknown as ExtensionAPI;
	const directory = dirname(executablePath);
	registerCursorCliOauthExtension(pi, {
		cwd: directory,
		agentDir: join(directory, "agent"),
		store,
		loadSettings: () => settings(executablePath),
		resolveExecutable: () => executablePath,
		runModelsProbe: async () => {},
	});
	if (!captured) throw new Error("extension did not register a provider");
	return captured;
}

async function turnText(stream: AssistantMessageEventStream): Promise<string> {
	let message: AssistantMessage | undefined;
	const events: AssistantMessageEvent[] = [];
	for await (const event of stream) {
		events.push(event);
		if (event.type === "done") message = event.message;
	}
	if (!message) throw new Error(`stream finished without a done event: ${JSON.stringify(events)}`);
	return message.content
		.filter((block): block is Extract<AssistantMessage["content"][number], { type: "text" }> => block.type === "text")
		.map((block) => block.text)
		.join("");
}

function turnContext(prompt: string) {
	return normalizeContext({ messages: [{ role: "user" as const, content: prompt, timestamp: NOW }] });
}

afterEach(() => {
	for (const name of [
		"SENPI_CURSOR_CLI_OAUTH_ENABLED",
		"SENPI_CURSOR_CLI_OAUTH_FORCE",
		"SENPI_CURSOR_CLI_OAUTH_EXECUTION_MODE",
		"SENPI_CURSOR_CLI_OAUTH_EXECUTABLE",
	]) {
		delete process.env[name];
	}
	for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("cursor-cli-oauth guardrail notices", () => {
	it("shows the force-disabled warning on the first turn only", async () => {
		const directory = temporaryDirectory();
		const executable = fixtureExecutable(directory);
		const store = await makeStore();
		process.env.SENPI_CURSOR_CLI_OAUTH_ENABLED = "1";
		process.env.SENPI_CURSOR_CLI_OAUTH_FORCE = "false";
		process.env.SENPI_CURSOR_CLI_OAUTH_EXECUTION_MODE = "agent";
		process.env.SENPI_CURSOR_CLI_OAUTH_EXECUTABLE = executable;
		const config = captureConfig(store, executable);
		const streamSimple = config.streamSimple;
		if (!streamSimple) throw new Error("registered provider has no streamSimple");

		const first = await turnText(streamSimple(model, turnContext("first turn"), { sessionId: "guardrail-session" }));
		const second = await turnText(
			streamSimple(model, turnContext("second turn"), { sessionId: "guardrail-session" }),
		);

		expect(first).toContain("forceExecution is disabled in agent mode");
		expect(second).not.toContain("forceExecution is disabled in agent mode");
	});
});
