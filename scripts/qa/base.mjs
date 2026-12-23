// One-off trial of a published senpi: a real turn against a local fake model that asks for one shell command.
// Usage: node release-shell-trial.mjs <install dir> <label>. Prints one JSON line; the command's output must come back.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [, , installDir, label] = process.argv;
const command = "echo trial-$((6*7)); uname -s; command -v bash";
// In a default session the shell is reached from an eval cell, as a real model does it.
const cell = { language: "js", summary: "run", code: "const r = await tool.bash({ command: 'echo hi | cat /dev/stdin; echo trial-42' }); print('RUNTIME ' + (typeof Bun === 'undefined' ? 'node' : 'bun') + ' ' + r.text)" };
const event = (data) => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const answer = (block, delta, stop) =>
	[
		{ type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
		{ type: "content_block_start", index: 0, content_block: block },
		{ type: "content_block_delta", index: 0, delta },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	].map(event).join("");

let toolResult;
let requests = 0;
let tools = [];
const server = createServer(async (request, response) => {
	let text = "";
	for await (const chunk of request) text += chunk;
	const body = JSON.parse(text);
	requests++;
	tools = (body.tools ?? []).map((tool) => tool.name);
	const result = body.messages.flatMap((message) => (Array.isArray(message.content) ? message.content : [])).find((part) => part.type === "tool_result");
	if (result) toolResult = { isError: result.is_error === true, text: typeof result.content === "string" ? result.content : (result.content ?? []).map((part) => part.text ?? "").join("") };
	response.writeHead(200, { "content-type": "text/event-stream" });
	response.end(
		result || requests >= 4
			? answer({ type: "text", text: "" }, { type: "text_delta", text: "done" }, "end_turn")
			: answer({ type: "tool_use", id: "t1", name: "eval", input: {} }, { type: "input_json_delta", partial_json: JSON.stringify(cell) }, "tool_use"),
	);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");

// TRIAL_ROOT: never the small root disk; the copy of the runtime in it is about 500 MB, so it goes at every exit.
const home = mkdtempSync(join(process.env.TRIAL_ROOT ?? (process.platform === "linux" && !process.env.CI ? "/scratch/qkim/senpi12" : tmpdir()), "senpi-trial-"));
for (const s of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(s, () => process.exit(1));
// A started senpi writes on after an abort, so it ends first; the last writes of a killed one need a moment.
const started = new Set();
process.on("exit", () => { for (const c of started) { try { process.kill(-c.pid, "SIGKILL"); } catch {} try { c.kill("SIGKILL"); } catch {} } for (let i = 0; i < 20; i++) { try { rmSync(home, { recursive: true, force: true }); } catch {} Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, started.size ? 50 : 1); if (!started.size) break; } });
const agentDir = join(home, "agent");
mkdirSync(agentDir);
const model = { id: "x", name: "x", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1000 };
writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { local: { baseUrl: `http://127.0.0.1:${server.address().port}`, apiKey: "test", api: "anthropic-messages", models: [model] } } }));
const cli = join(installDir, "node_modules/@code-yeongyu/senpi/dist/bundle/cli.js");
const env = { ...process.env, HOME: home, USERPROFILE: home, SENPI_CODING_AGENT_DIR: agentDir, PI_TELEMETRY: "0" };
const runCli = async (...args) => {
	const child = spawn(process.env.RT ?? process.execPath, [cli, ...args], { cwd: home, detached: true, env, stdio: [process.env.STDIN_KIND === "pipe" ? "pipe" : process.env.STDIN_KIND === "inherit" ? "inherit" : "ignore", "pipe", "pipe"] });
	started.add(child); child.once("exit", () => started.delete(child));
	let out = "";
	let err = "";
	child.stdout.on("data", (chunk) => (out += chunk));
	child.stderr.on("data", (chunk) => (err += chunk));
	const timer = setTimeout(() => child.kill(), 120_000);
	const [code] = await once(child, "close");
	clearTimeout(timer);
	return { code, out: out.trim().slice(-300), err: err.trim().slice(-600) };
};
const version = await runCli("--version");
const turn = await runCli("--print", "--no-session", "--provider", "local", "--model", "x", "run the command");
server.close();
server.closeAllConnections();
const ran = toolResult !== undefined && !toolResult.isError && toolResult.text.includes("trial-42");
console.log(`TRIAL ${JSON.stringify({ label, version: version.out, commandRan: ran, toolResult, answered: turn.out, exit: turn.code, requests, hasEvalTool: tools.includes("eval"), stderr: turn.err })}`);
