import { join } from "node:path";
import { RpcClient } from "../../../.agents/skills/senpi-qa/scripts/lib/rpc-client.mjs";
import { CommandHome } from "../command-home.ts";
import { BenchError } from "../errors.ts";
import { property } from "../json.ts";
import type { Measurement, PathDefinition, PathTarget } from "../path.ts";
import { shows } from "../steps.ts";
import type { OmoTerminal } from "../terminal.ts";

const EVENTS = 1_000;
const CLIENTS = 4;
const ANSWER_LIMIT_MS = 20_000;
/** All words are equally long, so the fake model sends each as one chunk. */
const WORDS = Array.from({ length: EVENTS }, (_, index) => `w${String(index).padStart(4, "0")} `);

/** An omo RPC host on a socket in its home, and the client processes connected to it. */
class Host implements AsyncDisposable {
	readonly terminal: OmoTerminal;
	readonly #home: CommandHome;
	readonly #socket: string;
	readonly #clients = new DisposableStack();

	constructor(home: CommandHome) {
		this.#home = home;
		this.#socket = join(home.dir, "host.sock");
		const listen = ["--mode", "rpc", "--multi-session", "--listen", this.#socket];
		this.terminal = home.start([...home.omo, ...listen, "--provider", "mock", "--model", "mock-model"]);
	}

	listening(): Promise<number> {
		return this.terminal.waitFor("the listening host", shows("rpc listening on"));
	}

	/** Starts a client process. Without the home in its environment, its CPU time is not counted as the host's. */
	connect(): RpcClient {
		const env = { ...process.env, SENPI_RPC_KEY_ROOT: this.#home.agentDir };
		// Named first: the helper is plain JavaScript, and TypeScript infers only `extraArgs` for its options.
		const options = { attach: this.#socket, env, cwd: this.#home.cwd, extraArgs: [] };
		return this.#clients.adopt(new RpcClient(options), (client) => client.close());
	}

	async [Symbol.asyncDispose](): Promise<void> {
		this.#clients.dispose();
		await this.terminal[Symbol.asyncDispose]();
	}
}

/** Sends a command and returns the data of its answer. */
async function ask(client: RpcClient, command: { readonly type: string } & Record<string, unknown>): Promise<unknown> {
	const response: unknown = await client.send(command, { timeoutMs: ANSWER_LIMIT_MS });
	if (property(response, "success") !== true) {
		throw new BenchError(`${command.type} was refused: ${JSON.stringify(response)}`);
	}
	return property(response, "data");
}

async function attachOne(target: PathTarget): Promise<Measurement> {
	await using home = await CommandHome.open({ target });
	{
		await using first = new Host(home);
		await first.listening();
	}
	await using host = new Host(home);
	const { terminal } = host;
	const listeningAt = await host.listening();
	const client = host.connect();
	await ask(client, { type: "get_protocol_info" });
	const connectedAt = performance.now();
	const opened = await ask(client, { type: "open_session", cwd: home.cwd });
	const openedAt = performance.now();
	const state = await ask(client, { type: "get_state", sessionId: property(opened, "sessionId") });
	const answeredAt = performance.now();
	const model = property(property(state, "model"), "id");
	if (model !== "mock-model" || property(state, "sessionId") !== property(opened, "durableSessionId")) {
		throw new BenchError(`get_state did not answer for the opened session: ${JSON.stringify(state)}`);
	}
	return terminal.measure(terminal.start, [answeredAt - terminal.startedAt], {
		listeningMs: [listeningAt - terminal.startedAt],
		connectedMs: [connectedAt - terminal.startedAt],
		sessionOpenMs: [openedAt - terminal.startedAt],
	});
}

const wordOf = (event: unknown): unknown => {
	const update = property(event, "assistantMessageEvent");
	return property(update, "type") === "text_delta" ? property(update, "delta") : undefined;
};

/** Resolves with the moment `client` has received every word, each in an event of its own. */
async function receiveAll(client: RpcClient): Promise<number> {
	await client.waitForEvent((event: unknown) => wordOf(event) === WORDS.at(-1), { timeoutMs: ANSWER_LIMIT_MS });
	const at = performance.now();
	const words = client.events.map(wordOf).filter((word) => word !== undefined);
	if (words.length !== EVENTS || words.some((word, index) => word !== WORDS[index])) {
		throw new BenchError(`a client received ${words.length} text events, not the ${EVENTS} that were sent`);
	}
	return at;
}

async function streamToAll(target: PathTarget): Promise<Measurement> {
	await using home = await CommandHome.open({ answer: { text: WORDS.join(""), chunks: EVENTS }, target });
	await using host = new Host(home);
	const { terminal } = host;
	await host.listening();
	const first = host.connect();
	const opened = await ask(first, { type: "open_session", cwd: home.cwd });
	const sessionId = property(opened, "sessionId");
	const others = Array.from({ length: CLIENTS - 1 }, () => host.connect());
	const attach = { type: "attach_session", sessionId, durableSessionId: property(opened, "durableSessionId") };
	await Promise.all(others.map((client) => ask(client, attach)));
	await terminal.idle();
	const received = Promise.all([first, ...others].map(receiveAll));
	const from = terminal.mark();
	const [{ receivedAt }] = await Promise.all([
		terminal.request(1),
		ask(first, { type: "prompt", sessionId, message: "count" }),
	]);
	const lastAt = Math.max(...(await received));
	const answeredAt = await terminal.answered(1);
	return terminal.measure(from, [lastAt - receivedAt], {
		answerMs: [answeredAt - receivedAt],
		lagMs: [lastAt - answeredAt],
	});
}

export const path: PathDefinition = {
	id: "rpc-attach",
	rank: 14,
	ranked: "RPC host",
	action:
		"Use omo over its socket. attach: host process start, for the second time in the same home, until a new client process has the answer to get_state. 1000-events-4-clients: the fake server has the request until the last of 4 clients has all 1,000 text events of the answer",
	async run(session) {
		const target = session.target;
		await session.sample({ variant: "attach" }, () => attachOne(target));
		await session.sample({ variant: "1000-events-4-clients" }, () => streamToAll(target));
	},
};
