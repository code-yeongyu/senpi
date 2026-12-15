import { readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { Agent } from "@earendil-works/pi-agent-core";
import { streamSimple } from "@earendil-works/pi-ai/compat";
import { Type } from "typebox";
import { it, expect } from "vitest";
import { fauxTodotoolsPi, model } from "./todo-first-turn-harness.ts";

interface RequestBody {
	tools: { name: string }[];
	thinking?: { type: string };
	tool_choice?: { type: string };
	messages: unknown[];
}

it("allows real work alongside first-turn planning on thinking Opus 5.5", async () => {
	const dirs: string[] = [];
	const requests: RequestBody[] = [];
	const calls: string[] = [];
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req) raw += chunk;
		const body: RequestBody = JSON.parse(raw);
		requests.push(body);
		if (body.thinking && body.thinking.type !== "disabled" && body.tool_choice?.type === "tool") {
			res.writeHead(400, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					type: "error",
					error: { type: "invalid_request_error", message: "Thinking is not compatible with forced tool use." },
				}),
			);
			return;
		}
		// Model the ambiguous prerequisite as a restriction on the first action.
		const restricted =
			body.tools.every((t) => t.name === "todo") ||
			/Before continuing, call the todo tool|only (?:use )?todo/i.test(raw);
		const read = !restricted && requests.length === 1;
		res.writeHead(200, { "content-type": "text/event-stream" });
		function send(type: string, data: object = {}) {
			res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...data }) + "\n\n");
		}
		send("message_start", {
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				content: [],
				usage: { input_tokens: 10, output_tokens: 0 },
			},
		});
		send("content_block_start", {
			index: 0,
			content_block: read
				? { type: "tool_use", id: "toolu_read", name: "read", input: {} }
				: { type: "text", text: "" },
		});
		send("content_block_delta", {
			index: 0,
			delta: read
				? { type: "input_json_delta", partial_json: "{}" }
				: { type: "text_delta", text: restricted ? "This turn only gave me the todo tool" : "Done" },
		});
		send("content_block_stop", { index: 0 });
		send("message_delta", { delta: { stop_reason: read ? "tool_use" : "end_turn" }, usage: { output_tokens: 5 } });
		send("message_stop");
		res.end();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const addr = server.address();
		if (!addr || typeof addr === "string") throw Error("Missing listener");
		const opus = { ...model("claude-opus-5-5"), baseUrl: "http://127.0.0.1:" + addr.port };
		const pi = fauxTodotoolsPi(dirs, { model: opus, setting: "force" });
		const prompt = "Read the project manifest";
		const start = await pi.startTurn(prompt);
		const agent = new Agent({
			streamFn: streamSimple,
			getApiKey: () => "dummy",
			onPayload: (payload) => pi.providerRequest(payload as Record<string, unknown>, opus),
			initialState: {
				model: opus,
				thinkingLevel: "high",
				systemPrompt: start.systemPrompt,
				tools: ["read", "todo"].map((name) => ({
					name,
					label: name,
					description: name,
					parameters: Type.Object({}),
					execute: async () => {
						calls.push(name);
						return { content: [{ type: "text" as const, text: "manifest" }], details: {} };
					},
				})),
			},
		});
		await agent.prompt(
			[prompt, start.message?.content ?? ""].map((content) => ({ role: "user" as const, content, timestamp: 0 })),
		);
		expect(JSON.stringify(requests[0].messages)).toContain("phased list");
		expect(calls).toEqual(["read"]);
		expect(requests).toHaveLength(2);
		expect(requests[0].tools.map((t) => t.name)).toEqual(["read", "todo"]);
		expect(requests[0].thinking?.type).toBe("adaptive");
		expect(requests[0].tool_choice?.type ?? "auto").toBe("auto");
		expect(JSON.stringify(requests[1].messages)).toContain("tool_result");
	} finally {
		server.closeAllConnections();
		server.close();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	}
});

it("distinguishes a text-only opening from an empty tool set", async () => {
	const dirs: string[] = [];
	try {
		const opus = model("claude-opus-5-5");
		const pi = fauxTodotoolsPi(dirs, { model: opus, setting: "force" });
		await pi.startTurn();
		await pi.providerRequest({ tools: [{ name: "read" }, { name: "todo" }], thinking: { type: "adaptive" } }, opus);
		await pi.emit("message_end", {
			message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Done" }] },
		});
		const log = readFileSync(dirs[0] + "/agent/logs/session.log", "utf8");
		expect(JSON.parse(log.trim().split("\n").at(-1) ?? "{}")).toMatchObject({
			event: "todo_first_turn_text_only",
			kind: "offered_tools",
			count: 2,
		});
		expect(log).not.toContain("Done");
	} finally {
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	}
});
