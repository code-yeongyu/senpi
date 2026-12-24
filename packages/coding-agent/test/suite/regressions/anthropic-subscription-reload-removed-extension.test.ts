/**
 * A reload that drops an extension must not re-send the conversation to Claude Code when what senpi sends in front of
 * it (instructions and tools) is unchanged, and must never continue on the dropped extension's tools or instructions.
 *
 * Drives a real AgentSession through the real provider stream and resident registry against a scripted SDK that
 * records each spawned process with the options it was given.
 */

import type { StreamFn } from "@earendil-works/pi-agent-core";
import { getCurrentTools, wrapStreamWithModelRecovery } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { CLAUDE_SDK_OAUTH_API_ID } from "../../../src/core/extensions/builtin/anthropic-subscription/api-id.ts";
import {
	type Options,
	overrideSdkBoundary,
	type SDKMessage,
	type SdkQuery,
} from "../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { overrideSessionRegistryBoundary } from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry.ts";
import { registerSessionRegistry } from "../../../src/core/extensions/builtin/anthropic-subscription/session-registry-wiring.ts";
import { streamAnthropicSubscription } from "../../../src/core/extensions/builtin/anthropic-subscription/stream.ts";
import { toBuiltinProviderContext } from "../../../src/core/extensions/builtin/provider-context.ts";
import type { ExtensionFactory } from "../../../src/core/extensions/types.ts";
import {
	installSingleAccountLane,
	resetScriptedSdk,
	SCRIPTED_PROVIDER,
	ScriptedResidentQuery,
	sdkMessage,
	streamEvent,
} from "../../helpers/anthropic-subscription-scripted-sdk.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../utilities.ts";
import { createHarness, type Harness } from "../harness.ts";

const TOOL = "dropped_tool";
const INSTRUCTION = "Instruction of the dropped extension.";

const answer = (sessionId: string, userUuid: string): SDKMessage[] => [
	streamEvent(sessionId, { type: "message_start", message: { usage: { input_tokens: 10 } } }),
	streamEvent(sessionId, { type: "content_block_start", index: 0, content_block: { type: "text" } }),
	streamEvent(sessionId, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "reply" } }),
	streamEvent(sessionId, { type: "content_block_stop", index: 0 }),
	streamEvent(sessionId, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } }),
	sdkMessage({
		type: "result",
		subtype: "success",
		result: "reply",
		user_message_uuid: userUuid,
		session_id: sessionId,
		usage: { input_tokens: 10, output_tokens: 4 },
	}),
];

/** Keeps the first answer's last message back until the test releases it, so a reload can run inside the turn. */
class HeldAnswer {
	readonly reached = Promise.withResolvers<void>();
	readonly released = Promise.withResolvers<void>();
}

class HoldableQuery extends ScriptedResidentQuery {
	held: HeldAnswer | undefined;
	private closed = false;

	override async next(): Promise<IteratorResult<SDKMessage>> {
		const item = await super.next();
		if (this.held && !item.done && item.value.type === "result") {
			this.held.reached.resolve();
			await this.held.released.promise;
			if (this.closed) return { value: undefined, done: true };
		}
		return item;
	}

	override close(): void {
		this.closed = true;
		super.close();
	}
}

function installSdk(held?: HeldAnswer): HoldableQuery[] {
	const processes: HoldableQuery[] = [];
	const query: SdkQuery = ({ prompt, options }) => {
		if (typeof prompt === "string") throw new Error("Expected streaming input");
		const process = new HoldableQuery(prompt, answer, options);
		if (processes.length === 0) process.held = held;
		processes.push(process);
		return process;
	};
	overrideSdkBoundary({
		query,
		createSdkMcpServer: ((server: { tools: { name: string }[] }) => ({
			type: "sdk",
			name: server.tools.map((tool) => tool.name).join(","),
		})) as never,
	});
	overrideSessionRegistryBoundary({ queryFactory: query });
	return processes;
}

const carries = (options: Options | undefined) => ({
	tool: JSON.stringify(options?.mcpServers ?? {}).includes(TOOL),
	instruction: JSON.stringify(options?.systemPrompt ?? "").includes(INSTRUCTION),
});

const givesNothing: ExtensionFactory = () => {};
const givesTool: ExtensionFactory = (pi) => {
	pi.registerTool({
		name: TOOL,
		label: TOOL,
		description: "Tool of the dropped extension",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "text", text: "ok" }], details: undefined }),
	});
};
const givesInstruction: ExtensionFactory = (pi) => {
	pi.on("before_agent_start", (event) => ({ systemPrompt: `${event.systemPrompt}\n\n${INSTRUCTION}` }));
};

const streamFn: StreamFn = (model, context, options) =>
	wrapStreamWithModelRecovery(
		streamAnthropicSubscription(model, toBuiltinProviderContext(context), { cwd: process.cwd(), ...options }),
		model,
		getCurrentTools(context.messages),
	);

const harnesses: Harness[] = [];

/** A session whose next reload loads every extension again except `dropped`. */
async function sessionDropping(dropped: ExtensionFactory): Promise<Harness> {
	await installSingleAccountLane();
	const lane = { name: "lane", factory: (pi: Parameters<ExtensionFactory>[0]) => registerSessionRegistry(pi) };
	let extensions = await createTestExtensionsResult([lane, { name: "dropped", factory: dropped }]);
	const harness = await createHarness({
		api: CLAUDE_SDK_OAUTH_API_ID,
		provider: SCRIPTED_PROVIDER,
		models: [{ id: "claude-test", contextWindow: 200_000 }],
		resourceLoader: {
			...createTestResourceLoader(),
			getExtensions: () => extensions,
			reload: async () => {
				extensions = await createTestExtensionsResult([lane]);
			},
		},
	});
	harnesses.push(harness);
	harness.agent.streamFunction = streamFn;
	harness.agent.sessionId = harness.sessionManager.getSessionId();
	return harness;
}

const submissions = (processes: readonly HoldableQuery[]) => processes.map((process) => process.submitted.length);

afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
	resetScriptedSdk();
});

describe("anthropic-subscription across a reload that drops an extension", () => {
	it("keeps the resident process when the instructions and tools are unchanged", async () => {
		const processes = installSdk();
		const harness = await sessionDropping(givesNothing);
		await harness.session.prompt("first");

		await harness.session.reload();
		await harness.session.prompt("second");

		expect(submissions(processes)).toEqual([2]);
	});

	it.each([
		{ gave: "a tool", dropped: givesTool, before: { tool: true, instruction: false } },
		{ gave: "an instruction", dropped: givesInstruction, before: { tool: false, instruction: true } },
	])("restarts the process without it when the dropped extension gave $gave", async ({ dropped, before }) => {
		const processes = installSdk();
		const harness = await sessionDropping(dropped);
		await harness.session.prompt("first");

		await harness.session.reload();
		await harness.session.prompt("second");

		expect(submissions(processes)).toEqual([1, 1]);
		expect(processes.map((process) => carries(process.options))).toEqual([
			before,
			{ tool: false, instruction: false },
		]);
	});

	it.each([
		{ gave: "nothing", dropped: givesNothing, expected: [2] },
		{ gave: "a tool", dropped: givesTool, expected: [1, 1] },
	])("lets a running turn finish when the dropped extension gave $gave", async ({ dropped, expected }) => {
		const held = new HeldAnswer();
		const processes = installSdk(held);
		const harness = await sessionDropping(dropped);
		const running = harness.session.prompt("first");
		await held.reached.promise;

		await harness.session.reload();
		held.released.resolve();
		await running;
		await harness.session.prompt("second");

		const answers = harness.eventsOfType("message_end").map((event) => event.message);
		expect(answers.flatMap((message) => (message.role === "assistant" ? [message.stopReason] : []))).toEqual([
			"stop",
			"stop",
		]);
		expect(submissions(processes)).toEqual(expected);
		expect(carries(processes.at(-1)?.options)).toEqual({ tool: false, instruction: false });
	});
});
