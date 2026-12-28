// The context dispatch boundaries: a handler's shorter prefix stays a change, and replacing every visible message applies.
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { dispatchContextMessages } from "../../src/core/extensions/context-dispatch.ts";
import { ExtensionRunner } from "../../src/core/extensions/runner.ts";
import type { ContextEvent, Extension } from "../../src/core/extensions/types.ts";
import { createInMemoryModelRegistry } from "../model-runtime-test-utils.ts";
import { createTestExtensionsResult } from "../utilities.ts";

type DispatchInput = Parameters<typeof dispatchContextMessages>[1];
type HandlerSnapshot = DispatchInput["contextHandlers"][number];
type ContextHandler = HandlerSnapshot["handlers"][number];

function snapshot(ext: Extension, handler: ContextHandler): HandlerSnapshot {
	return { ext, handlers: [handler] };
}

function isContextEvent(value: unknown): value is ContextEvent {
	return (
		typeof value === "object" &&
		value !== null &&
		"type" in value &&
		value.type === "context" &&
		"messages" in value &&
		Array.isArray(value.messages)
	);
}

function contextEvent(args: readonly unknown[]): ContextEvent {
	const event = args[0];
	if (!isContextEvent(event)) throw new Error("expected a context event");
	return event;
}

function message(role: "system" | "user", text: string): AgentMessage {
	return role === "system"
		? { role: "system", content: text, timestamp: 1 }
		: { role: "user", content: text, timestamp: 1 };
}

function textOf(entry: AgentMessage | undefined): string {
	if (entry === undefined || !("content" in entry)) return "";
	return typeof entry.content === "string" ? entry.content : "";
}

function withText(entry: AgentMessage, text: string): AgentMessage {
	if (entry.role === "system") return { ...entry, content: text };
	if (entry.role === "user") return { ...entry, content: text };
	throw new Error(`unexpected message role ${entry.role}`);
}

async function boundaryRunner(): Promise<{ runner: ExtensionRunner; extension: Extension }> {
	const extensionsResult = await createTestExtensionsResult([() => {}], process.cwd());
	const extension = extensionsResult.extensions[0];
	if (extension === undefined) throw new Error("expected the test extension");
	const modelRegistry = await createInMemoryModelRegistry(AuthStorage.inMemory());
	const runner = new ExtensionRunner(
		extensionsResult.extensions,
		extensionsResult.runtime,
		process.cwd(),
		undefined,
		modelRegistry,
	);
	return { runner, extension };
}

async function dispatch(handler: ContextHandler, messages: AgentMessage[]): Promise<AgentMessage[]> {
	const { runner, extension } = await boundaryRunner();
	return dispatchContextMessages(messages, {
		contextHandlers: [snapshot(extension, handler)],
		contextWithSystemHandlers: [],
		createContext: (extensionPath) => runner.createContext(extensionPath),
		emitError: () => {},
		shouldReportHandlerFailure: () => false,
		source: "agent",
	});
}

describe("context dispatch boundaries", () => {
	it("keeps a handler's shorter prefix of the visible messages", async () => {
		const messages = [message("system", "sys"), message("user", "one"), message("user", "two")];

		const result = await dispatch(async (...args) => {
			const event = contextEvent(args);
			return { messages: event.messages.slice(0, 1) };
		}, messages);

		expect(result.map(textOf)).toEqual(["sys", "one"]);
	});

	it("applies a replacement of every visible message", async () => {
		const messages = [message("system", "sys"), message("user", "one"), message("user", "two")];

		const result = await dispatch(async (...args) => {
			const event = contextEvent(args);
			return { messages: event.messages.map((entry) => withText(entry, `${textOf(entry)}!`)) };
		}, messages);

		expect(result.map(textOf)).toEqual(["sys", "one!", "two!"]);
	});
});
