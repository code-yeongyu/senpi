import { afterEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import {
	type ExtensionContext,
	type ExtensionFactory,
	ExtensionRunner,
	type ToolCallEvent,
} from "../../src/core/extensions/index.ts";
import type { ExtensionToolHookLifecycleEvent, LoopHookCallFacts } from "../../src/core/extensions/runner.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createInMemoryModelRegistry } from "../model-runtime-test-utils.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { createTestExtensionsResult } from "../utilities.ts";

// senpi#9705: handler contexts share one surface per runner. Extensions still get what they always got: an object of
// their own whose members are own, enumerable, lazy and guarded against a stale runner.

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

async function sessionWith(...extensionFactories: ExtensionFactory[]): Promise<Harness> {
	const harness = await createHarness({ extensionFactories });
	harnesses.push(harness);
	return harness;
}

function onToolCall(handler: (ctx: ExtensionContext) => void): ExtensionFactory {
	return (pi) => {
		pi.on("tool_call", (_event, ctx) => handler(ctx));
	};
}

function toolCall(toolCallId = "call-1"): ToolCallEvent {
	return { type: "tool_call", toolCallId, toolName: "echo", input: {} };
}

function received(contexts: readonly ExtensionContext[], index = 0): ExtensionContext {
	const context = contexts[index];
	if (context === undefined) throw new Error(`no handler context at index ${index}`);
	return context;
}

describe("handler contexts", () => {
	it("builds the shared surface once for every handler of a runner", async () => {
		const contexts: ExtensionContext[] = [];
		const collect = onToolCall((ctx) => void contexts.push(ctx));
		const harness = await sessionWith(collect, collect, collect);
		const runner = harness.getExtensionRunner();

		await runner.emitToolCall(toolCall("call-1"));
		await runner.emitToolCall(toolCall("call-2"));
		contexts.push(runner.createContext(), runner.createCommandContext());

		// A surface built again brings a new getter and a new closure with it.
		expect(contexts).toHaveLength(8);
		expect(new Set(contexts.map((ctx) => Object.getOwnPropertyDescriptor(ctx, "model")?.get)).size).toBe(1);
		expect(new Set(contexts.map((ctx) => ctx.isIdle)).size).toBe(1);
	});

	it("reads members when they are used and refuses them once the runner is stale", async () => {
		const contexts: ExtensionContext[] = [];
		const harness = await sessionWith(onToolCall((ctx) => void contexts.push(ctx)));
		await harness.getExtensionRunner().emitToolCall(toolCall());
		const ctx = received(contexts);

		expect(ctx.sessionManager.getSessionName()).toBeUndefined();
		harness.session.setThinkingLevel("off");
		expect(ctx.thinkingLevel).toBe(harness.session.thinkingLevel);
		harness.session.dispose();

		expect(() => ctx.model).toThrow("stale");
		expect(() => ctx.isIdle()).toThrow("stale");
		expect(() => ctx.compact()).toThrow("stale");
	});

	it("gives a spread, a key listing and `in` every member of the call", async () => {
		const contexts: ExtensionContext[] = [];
		const harness = await sessionWith(onToolCall((ctx) => void contexts.push(ctx)));
		await harness.getExtensionRunner().emitToolCall(toolCall());
		const ctx = received(contexts);
		// One value, two methods the runner shares, two members of this call only.
		const members = ["model", "isIdle", "getSystemPrompt", "onUserActivity", "updateToolHookStatus"];

		expect(members.filter((member) => member in ctx)).toEqual(members);
		expect("notAMember" in ctx).toBe(false);
		const copy = { ...ctx };
		expect(Object.keys(copy)).toEqual(expect.arrayContaining(members));
		expect(Object.keys(copy).sort()).toEqual(Object.keys(ctx).sort());
		expect(copy.model).toBe(harness.getModel());
		expect(copy.isIdle()).toBe(true);
		// Reading the whole object leaves the handler's own context working and lazy.
		expect(ctx.model).toBe(harness.getModel());
		expect(Object.getOwnPropertyDescriptor(ctx, "model")).toMatchObject({
			get: expect.any(Function),
			enumerable: true,
			configurable: true,
		});
	});

	it("keeps what a handler changes on its context out of every other context", async () => {
		const contexts: ExtensionContext[] = [];
		const harness = await sessionWith(
			onToolCall((ctx) => {
				contexts.push(ctx);
				ctx.isIdle = () => false;
				Object.defineProperty(ctx, "model", { value: undefined });
				Reflect.deleteProperty(ctx, "compact");
			}),
			onToolCall((ctx) => void contexts.push(ctx)),
		);
		await harness.getExtensionRunner().emitToolCall(toolCall());
		const changed = received(contexts, 0);
		const other = received(contexts, 1);

		expect(changed).not.toBe(other);
		expect(changed.isIdle()).toBe(false);
		expect(changed.model).toBeUndefined();
		expect("compact" in changed).toBe(false);
		expect(Reflect.get(changed, "compact")).toBeUndefined();
		expect(Object.keys(changed)).not.toContain("compact");
		// A partial redefinition keeps the attributes the member had.
		expect(Object.getOwnPropertyDescriptor(changed, "model")).toMatchObject({ enumerable: true, configurable: true });
		expect(changed.getSystemPrompt()).toBe(other.getSystemPrompt());
		expect(other.isIdle()).toBe(true);
		expect(other.model).toBe(harness.getModel());
		expect(other.compact).toBeTypeOf("function");
	});

	it("refuses an assignment to a read-only member", async () => {
		const harness = await sessionWith();
		const ctx = harness.getExtensionRunner().createContext();

		expect(() => Object.assign(ctx, { cwd: "/elsewhere" })).toThrow(TypeError);
		expect(ctx.cwd).toBe(harness.tempDir);
	});

	it("serves one call's signal to that call's handlers only", async () => {
		const contexts: ExtensionContext[] = [];
		const harness = await sessionWith(onToolCall((ctx) => void contexts.push(ctx)));
		const runner = harness.getExtensionRunner();
		const first = new AbortController();
		const second = new AbortController();
		await runner.emitToolCall(toolCall("call-1"), { signal: first.signal });
		await runner.emitToolCall(toolCall("call-2"), { signal: second.signal });

		second.abort();

		expect(received(contexts, 0).signal?.aborted).toBe(false);
		expect(received(contexts, 1).signal?.aborted).toBe(true);
		expect(runner.createContext().signal).toBeUndefined();
	});

	it("shows before_agent_start handlers the prompt composed so far, and nobody else", async () => {
		const seen: string[] = [];
		const append: ExtensionFactory = (pi) => {
			pi.on("before_agent_start", (event, ctx) => {
				seen.push(ctx.getSystemPrompt());
				return { systemPrompt: `${event.systemPrompt}+` };
			});
		};
		const harness = await sessionWith(append, append);
		const runner = harness.getExtensionRunner();

		await runner.emitBeforeAgentStart("go", undefined, "composed", { cwd: harness.tempDir });

		expect(seen).toEqual(["composed", "composed+"]);
		expect(runner.createContext().getSystemPrompt()).toBe(harness.session.systemPrompt);
	});

	it("reports tool hook status under the handler's own run until that run ends", async () => {
		const updaters: Array<ExtensionContext["updateToolHookStatus"]> = [];
		const harness = await sessionWith(
			onToolCall((ctx) => {
				updaters.push(ctx.updateToolHookStatus);
				ctx.updateToolHookStatus?.("first");
			}),
			onToolCall((ctx) => {
				updaters[0]?.("too late");
				ctx.updateToolHookStatus?.("second");
			}),
		);
		const runner = harness.getExtensionRunner();
		const lifecycle: ExtensionToolHookLifecycleEvent[] = [];
		runner.setToolHookLifecycleObserver((event) => lifecycle.push(event));

		await runner.emitToolCall(toolCall());

		const started = lifecycle.filter((event) => event.phase === "start").map((event) => event.hookRunId);
		const updates = lifecycle.filter((event) => event.phase === "update");
		expect(new Set(started).size).toBe(2);
		expect(updates.map((event) => [event.hookRunId, event.statusMessage])).toEqual([
			[started[0], "first"],
			[started[1], "second"],
		]);
	});

	it("remembers the compaction a context began, for that context only", async () => {
		const harness = await sessionWith();
		const runner = harness.getExtensionRunner();
		const owner = runner.createContext();
		const other = runner.createContext();

		owner.beginCompaction?.({ reason: "threshold" });
		other.updateCompaction?.({ reason: "threshold", text: "not mine" });
		other.endCompaction?.({ reason: "threshold" });
		owner.updateCompaction?.({ reason: "threshold", text: "mine" });
		expect(harness.eventsOfType("compaction_progress").map((event) => event.text)).toEqual(["mine"]);
		expect(harness.eventsOfType("compaction_end")).toEqual([]);

		owner.endCompaction?.({ reason: "threshold", aborted: true });
		expect(harness.eventsOfType("compaction_end")).toHaveLength(1);
	});

	it("serves a runner without a session the facts bound to it and the loop call in progress", async () => {
		const cwd = process.cwd();
		const { extensions, runtime } = await createTestExtensionsResult([], cwd);
		const registry = await createInMemoryModelRegistry(AuthStorage.inMemory());
		const runner = new ExtensionRunner(extensions, runtime, cwd, undefined, registry);
		let call: LoopHookCallFacts | undefined;
		expect(() => runner.createContext().scopedModels).toThrow("scopedModels is loop-side and not bound");

		runner.bindSessionlessFacts({
			getAllTools: () => [],
			isProjectTrusted: () => true,
			scopedModels: () => [],
			loopHookCall: () => call,
		});
		const loopCall = (idle: boolean): LoopHookCallFacts => ({
			sessionManager: SessionManager.inMemory(),
			signal: new AbortController().signal,
			isIdle: () => idle,
			sendMessage: () => {},
			notify: () => {},
			appendEntry: () => {},
			sendUserMessage: () => {},
			hasPendingMessages: () => idle,
		});
		const firstCall = loopCall(true);
		call = firstCall;
		const first = runner.createContext();
		const secondCall = loopCall(false);
		call = secondCall;
		const second = runner.createContext();
		call = undefined;
		const outside = runner.createContext();

		expect(first.scopedModels).toEqual([]);
		expect([first.sessionManager, second.sessionManager]).toEqual([
			firstCall.sessionManager,
			secondCall.sessionManager,
		]);
		expect(first.signal).toBe(firstCall.signal);
		expect([first.isIdle(), second.isIdle()]).toEqual([true, false]);
		expect("sessionManager" in outside || Object.keys(outside).includes("sessionManager")).toBe(false);
		expect(() => outside.isIdle()).toThrow("isIdle is loop-side and not bound");
		expect(() => outside.beginCompaction).toThrow("beginCompaction is loop-side and not bound");
	});
});
