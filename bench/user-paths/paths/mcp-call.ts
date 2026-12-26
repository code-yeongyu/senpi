import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { repoRoot } from "../../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import { callTurns, type ScriptedCall, timeCalls, turnEnds } from "../call-turn.ts";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { compose, shows } from "../steps.ts";
import type { Mark, OmoTerminal } from "../terminal.ts";

const SERVER = "notes";
/** The repository's own stdio server, with the one tool it offers by default. */
const FIXTURE = join(repoRoot(), "packages/coding-agent/test/mcp/fixtures/stdio-server.ts");
/** Ten different notes: omo's loop guard adds a warning to a run of near-identical calls. */
const NOTES = [
	"home/oat-milk",
	"health/dentist-on-tuesday-morning",
	"wifi.txt",
	"primes/7919",
	"travel/passport-expires-in-march.md",
	"plants",
	"talks/2026/terminal-latency#outline",
	"trains?from=platform-3&at=0814",
	"work/slides/ask-mina",
	"library/return-before-the-fine-doubles",
];
const CALLS = NOTES.map((value, index): ScriptedCall => ({
	call: { id: `mcp-${index}`, name: `mcp_${SERVER}_tool_1`, args: { value } },
	result: `fixture tool_1 value=${value} mode=alpha`,
}));

function openWithServer(sample: Sample): OmoTerminal {
	const mcpServers = { [SERVER]: { command: process.execPath, args: [FIXTURE] } };
	// The agent directory lies beside the working directory.
	writeFileSync(join(dirname(sample.cwd), "agent", "mcp.json"), JSON.stringify({ mcpServers }));
	return sample.open();
}

async function connect(omo: OmoTerminal): Promise<{ readonly from: Mark; readonly ms: number }> {
	await compose(omo, `/mcp reconnect ${SERVER}`);
	const from = omo.mark();
	const sentAt = omo.type("\r");
	return {
		from,
		ms: (await omo.waitFor("the connected server", shows(`MCP reconnect ${SERVER} connected`))) - sentAt,
	};
}

async function measureConnect(sample: Sample): Promise<Measurement> {
	const omo = openWithServer(sample);
	const { from, ms } = await connect(omo);
	return omo.measure(from, [ms]);
}

async function measureCalls(sample: Sample): Promise<Measurement> {
	const omo = openWithServer(sample);
	await connect(omo);
	const { from, roundTripMs } = await timeCalls(omo, CALLS);
	const measured = omo.measure(from, roundTripMs);
	await turnEnds(omo);
	return measured;
}

export const path: PathDefinition = {
	id: "mcp-call",
	rank: 13,
	ranked: "MCP",
	action:
		"Use a local stdio MCP server. connect: Enter byte of /mcp reconnect written until omo shows the server as connected. call: last byte of the answer with one call of a 10-call turn sent until the fake server has received the request with its result",
	async run(session) {
		await session.sample({ variant: "connect" }, measureConnect);
		await session.sample({ variant: "call", turns: callTurns(CALLS) }, measureCalls);
	},
};
