import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { type JSONRPCMessage, LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import {
	installModernRequestAdapter,
	isModernMcpClient,
} from "../../../src/core/extensions/builtin/mcp/modern/request.ts";
import { callMcpToolRequest, listMcpTools } from "../../../src/core/extensions/builtin/mcp/tool-client.ts";

// senpi#4999 / senpi#8168 (upstream modelcontextprotocol/typescript-sdk#3090):
// Protocol.request() attaches an abort listener to options.signal without removing it.
// Both legacy (tool-client.ts withIsolatedSignal) and modern (modern/request.ts per-attempt
// AbortController + outer finally removeEventListener) paths must leave 0 attached listeners
// on long-lived caller AbortSignals.

function createMockClient(modern: boolean): Promise<Client> {
	const client = new Client({ name: "leak-test", version: "1.0.0" });
	const transport: Transport = {
		start: async () => {},
		close: async () => {},
		send: async (message: JSONRPCMessage) => {
			if (!("id" in message) || message.id === undefined) return;
			const id = message.id;
			const method = "method" in message ? message.method : "";
			queueMicrotask(() => {
				if (method === "initialize") {
					transport.onmessage?.({
						jsonrpc: "2.0",
						id,
						result: {
							protocolVersion: modern ? LATEST_PROTOCOL_VERSION : "2024-11-05",
							capabilities: { tools: {} },
							serverInfo: { name: "mock", version: "1.0.0" },
						},
					});
				} else if (method === "tools/list") {
					transport.onmessage?.({
						jsonrpc: "2.0",
						id,
						result: { tools: [{ name: "t", inputSchema: { type: "object" } }] },
					});
				} else if (method === "tools/call") {
					transport.onmessage?.({
						jsonrpc: "2.0",
						id,
						result: modern
							? { resultType: "complete", content: [{ type: "text", text: "ok" }] }
							: { content: [{ type: "text", text: "ok" }] },
					});
				}
			});
		},
	};
	return client.connect(transport).then(async () => {
		if (modern) await installModernRequestAdapter(client, { version: "2026-07-28" });
		return client;
	});
}

function spyAbortSignal() {
	const controller = new AbortController();
	let attached = 0;
	const origAdd = controller.signal.addEventListener.bind(controller.signal);
	const origRemove = controller.signal.removeEventListener.bind(controller.signal);
	controller.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
		attached++;
		return origAdd(...args);
	}) as AbortSignal["addEventListener"];
	controller.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
		attached--;
		return origRemove(...args);
	}) as AbortSignal["removeEventListener"];
	return { signal: controller.signal, attached: () => attached };
}

describe("senpi#4999 MCP tool-client AbortSignal listener isolation", () => {
	it("detaches caller AbortSignal listeners after every legacy listMcpTools and callMcpToolRequest", async () => {
		const client = await createMockClient(false);
		expect(isModernMcpClient(client)).toBe(false);
		const spy = spyAbortSignal();

		await listMcpTools(client, undefined, { signal: spy.signal });
		for (let i = 0; i < 20; i++) {
			await callMcpToolRequest(client, { name: "t", arguments: {} }, undefined, {
				signal: spy.signal,
				onprogress: () => {},
				...(i % 2 === 0 ? { maxTotalTimeout: 30_000 } : {}),
			});
		}

		await client.close();
		expect(spy.attached()).toBe(0);
	});

	it("detaches caller AbortSignal listeners after every modern listMcpTools and callMcpToolRequest", async () => {
		const client = await createMockClient(true);
		expect(isModernMcpClient(client)).toBe(true);
		const spy = spyAbortSignal();

		await listMcpTools(client, undefined, { signal: spy.signal });
		for (let i = 0; i < 10; i++) {
			await callMcpToolRequest(client, { name: "t", arguments: {} }, undefined, {
				signal: spy.signal,
				onprogress: () => {},
			});
		}

		await client.close();
		expect(spy.attached()).toBe(0);
	});
});
