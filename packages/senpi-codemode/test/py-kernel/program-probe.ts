import { createServer, type Socket } from "node:net";

/** Bounds a hang only: every wait below resolves on a socket event. */
const EVENT_BOUND_MS = 15_000;

interface Program {
	readonly socket: Socket;
	readonly pid: number;
	readonly exited: Promise<void>;
	readonly lines: string[];
	onLine: (() => void) | undefined;
}

/**
 * Programs a cell starts connect here and hold the socket for as long as they live, so a start and an exit are events
 * instead of `ps` polls. A program also exits when its socket closes, so none outlives the test that started it.
 */
export class ProgramProbe {
	readonly #programs = new Map<string, Program>();
	readonly #arrivals = new Map<string, PromiseWithResolvers<Program>>();
	readonly #server = createServer((socket) => this.#accept(socket));

	static async listen(): Promise<ProgramProbe> {
		const probe = new ProgramProbe();
		await new Promise<void>((resolve) => probe.#server.listen(0, "127.0.0.1", resolve));
		return probe;
	}

	/** Python source that defines `program(name, *flags)`: the argv of a program that reports to this probe. */
	get prelude(): string {
		const address = this.#server.address();
		if (address === null || typeof address === "string") throw new Error("program probe is not listening");
		const source = [
			"import os, signal, socket, subprocess, sys",
			"name, flags = sys.argv[1], sys.argv[2:]",
			"if 'ignore-term' in flags: signal.signal(signal.SIGTERM, signal.SIG_IGN)",
			`link = socket.create_connection(('127.0.0.1', ${address.port}))`,
			"link.sendall(f'{name} {os.getpid()}\\n'.encode())",
			"for line in link.makefile():",
			"    word, _, rest = line.strip().partition(' ')",
			"    if word == 'start': subprocess.Popen([sys.executable, '-c', os.environ['PROBE_SOURCE'], rest])",
			"    link.sendall(b'ok\\n')",
		].join("\n");
		return [
			"import os, shlex, subprocess, sys",
			`os.environ['PROBE_SOURCE'] = ${JSON.stringify(source)}`,
			"def program(name, *flags): return [sys.executable, '-c', os.environ['PROBE_SOURCE'], name, *flags]",
		].join("\n");
	}

	async started(name: string): Promise<number> {
		return (await this.#program(name)).pid;
	}

	async exited(name: string): Promise<void> {
		const program = await this.#program(name);
		await bounded(program.exited, `${name} (pid ${program.pid}) is still running`);
	}

	async ask(name: string, line = "ping"): Promise<string> {
		const program = await this.#program(name);
		const answer = new Promise<string>((resolve) => {
			program.onLine = () => resolve(program.lines.shift() ?? "");
		});
		program.socket.write(`${line}\n`);
		return await bounded(
			Promise.race([answer, program.exited.then(() => Promise.reject(new Error(`${name} exited`)))]),
			`${name} did not answer`,
		);
	}

	async close(): Promise<void> {
		for (const program of this.#programs.values()) program.socket.destroy();
		await new Promise<void>((resolve) => this.#server.close(() => resolve()));
	}

	async #program(name: string): Promise<Program> {
		return await bounded(this.#arrival(name).promise, `${name} did not start`);
	}

	#arrival(name: string): PromiseWithResolvers<Program> {
		const known = this.#arrivals.get(name);
		if (known !== undefined) return known;
		const arrival = Promise.withResolvers<Program>();
		this.#arrivals.set(name, arrival);
		return arrival;
	}

	#accept(socket: Socket): void {
		const exited = new Promise<void>((resolve) => socket.once("close", () => resolve()));
		// A killed program can reset the connection; its "close" event follows and is what the probe reports.
		socket.on("error", () => undefined);
		let buffered = "";
		let program: Program | undefined;
		socket.on("data", (chunk) => {
			buffered += String(chunk);
			for (let end = buffered.indexOf("\n"); end >= 0; end = buffered.indexOf("\n")) {
				const line = buffered.slice(0, end);
				buffered = buffered.slice(end + 1);
				if (program !== undefined) {
					program.lines.push(line);
					program.onLine?.();
					continue;
				}
				const [name = "", pid] = line.split(" ");
				program = { socket, pid: Number(pid), exited, lines: [], onLine: undefined };
				this.#programs.set(name, program);
				this.#arrival(name).resolve(program);
			}
		});
	}
}

async function bounded<T>(event: Promise<T>, message: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const bound = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(message)), EVENT_BOUND_MS);
	});
	try {
		return await Promise.race([event, bound]);
	} finally {
		clearTimeout(timer);
	}
}
