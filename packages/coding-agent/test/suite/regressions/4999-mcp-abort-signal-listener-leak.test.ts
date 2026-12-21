import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { callMcpToolRequest } from "../../../src/core/extensions/builtin/mcp/tool-client.ts";

// senpi#4999 / senpi#8168: @modelcontextprotocol/sdk Protocol.request() attaches an abort listener
// to options.signal without removing it. callMcpToolRequest must isolate a per-call AbortController
// and remove its forwarding listener in finally so long-lived session/connection signals do not
// accumulate listeners and pin onprogress / tool context closures.
describe("senpi#4999 MCP tool-client AbortSignal listener isolation", () => {
	it("detaches caller AbortSignal listeners after every legacy callMcpToolRequest so closures do not leak", async () => {
		const client = new Client({ name: "leak-test", version: "1.0.0" });
		const transport: Transport = {
			start: async () => {},
			close: async () => {},
			send: async (message: JSONRPCMessage) => {
				if ("id" in message && message.id !== undefined) {
					const id = message.id;
					const method = "method" in message ? message.method : "";
					queueMicrotask(() => {
						if (method === "initialize") {
							transport.onmessage?.({
								jsonrpc: "2.0",
								id,
								result: {
									protocolVersion: "2024-11-05",
									capabilities: { tools: {} },
									serverInfo: { name: "mock", version: "1.0.0" },
								},
							});
						} else {
							transport.onmessage?.({
								jsonrpc: "2.0",
								id,
								result: { content: [{ type: "text", text: "ok" }] },
							});
						}
					});
				}
			},
		};
		await client.connect(transport);

		// Spy addEventListener / removeEventListener on a long-lived shared AbortSignal
		const longLived = new AbortController();
		let attached = 0;
		const origAdd = longLived.signal.addEventListener.bind(longLived.signal);
		const origRemove = longLived.signal.removeEventListener.bind(longLived.signal);
		longLived.signal.addEventListener = ((...args: Parameters<AbortSignal["addEventListener"]>) => {
			attached++;
			return origAdd(...args);
		}) as AbortSignal["addEventListener"];
		longLived.signal.removeEventListener = ((...args: Parameters<AbortSignal["removeEventListener"]>) => {
			attached--;
			return origRemove(...args);
		}) as AbortSignal["removeEventListener"];

		for (let i = 0; i < 20; i++) {
			// Test both without maxTotalTimeout and with maxTotalTimeout
			await callMcpToolRequest(client, { name: "t", arguments: {} }, undefined, {
				signal: longLived.signal,
				onprogress: () => {},
				...(i % 2 === 0 ? { maxTotalTimeout: 30_000 } : {}),
			});
		}

		await client.close();
		expect(attached).toBe(0);
	});
});
