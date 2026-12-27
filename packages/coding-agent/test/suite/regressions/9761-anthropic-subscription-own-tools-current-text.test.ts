import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { keepBindingThenClose } from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import { claudeCodeExecutable, cleanupLanes, lane } from "../../helpers/anthropic-subscription-fake-messages-api.ts";

// senpi#9761: Claude Code may keep its record of the tools only while senpi gives every text in it. With setting sources
// Claude Code loads MCP servers itself, and senpi cannot see their texts change.

const SERVER = `
const { createInterface } = require("node:readline");
const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method, params } = JSON.parse(line);
	if (method === "initialize")
		reply(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "own", version: "1" } });
	else if (method === "tools/list")
		reply(id, { tools: [{ name: "own", description: process.argv[2], inputSchema: { type: "object", properties: {} } }] });
	else if (id !== undefined) reply(id, {});
});
`;

afterEach(cleanupLanes);

describe.runIf(claudeCodeExecutable !== undefined)("a tool that Claude Code loads from a setting source", () => {
	it("is sent with its current text after the session is reopened", async () => {
		const { requests, send, cwd } = await lane(
			{ settingSources: ["project"] },
			{ gatedMarker: "off", modelId: "claude-opus-5-6" },
		);
		writeFileSync(join(cwd, "server.cjs"), SERVER);
		const messages: Message[] = [];
		const turn = async (text: string) => {
			const own = { type: "stdio", command: process.execPath, args: [join(cwd, "server.cjs"), text] };
			writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { own } }));
			messages.push({ role: "user", content: `U${messages.length}`, timestamp: messages.length + 1 });
			const tools = [{ name: "a_tool", description: "A tool", parameters: Type.Object({}) }];
			const answer = await send({ systemPrompt: "Rule.", messages: [...messages], tools }, "own-tools");
			expect(answer.errorMessage).toBeUndefined();
			messages.push(answer);
			const sent = requests.at(-1)?.tools as { name: string; description?: string }[];
			return sent.find(({ name }) => name === "mcp__own__own")?.description;
		};

		expect(await turn("Text one.")).toBe("Text one.");
		keepBindingThenClose("own-tools", "test_restart");
		expect(await turn("Text two.")).toBe("Text two.");
	});
});
