import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { makeSandbox } from "../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import { startFakeModelServer } from "../../.agents/skills/senpi-qa/scripts/lib/fake-model-server.mjs";
import { writeMockModelsJson } from "../../.agents/skills/senpi-qa/scripts/lib/mock-loop-support.mjs";
import { BenchError, errorText } from "./errors.ts";
import type { Measurement, PathSession, Sample, SampleOptions } from "./path.ts";
import type { SampleRow } from "./report.ts";
import { writeSession } from "./seed-session.ts";
import { type Mode, OmoTerminal } from "./terminal.ts";

const DROP_PAGE_CACHE = "sync && echo 3 > /proc/sys/vm/drop_caches";

export interface BenchTarget {
	/** The launcher script of the omo checkout under test. */
	readonly launcher: string;
	readonly mode: Mode;
}

function dropPageCache(): void {
	const shell = ["sh", "-c", DROP_PAGE_CACHE];
	const result = Bun.spawnSync(process.getuid?.() === 0 ? shell : ["sudo", "-n", ...shell]);
	if (!result.success) {
		throw new BenchError(`a cold sample needs root or passwordless sudo to empty the page cache: ${result.stderr}`);
	}
}

/** Collects the rows of one path over all its runs. */
export class BenchSession implements PathSession {
	readonly rows: SampleRow[] = [];
	readonly #target: BenchTarget;
	#run = 0;
	#deadline = 0;

	constructor(target: BenchTarget) {
		this.#target = target;
	}

	/** Begins run number `run`; samples that `limitMs` leaves no time for become failed rows. */
	startRun(run: number, limitMs: number): void {
		this.#run = run;
		this.#deadline = performance.now() + limitMs;
	}

	async sample(options: SampleOptions, body: (sample: Sample) => Promise<Measurement>): Promise<void> {
		const row = { variant: options.variant, run: this.#run };
		try {
			if (performance.now() > this.#deadline) throw new BenchError("not started: this run used up its time limit");
			this.rows.push({ ...row, ok: true, ...(await this.#take(options, body)) });
		} catch (error) {
			this.rows.push({ ...row, ok: false, error: errorText(error) });
		}
	}

	async #take(options: SampleOptions, body: (sample: Sample) => Promise<Measurement>): Promise<Measurement> {
		await using cleanup = new AsyncDisposableStack();
		const box = cleanup.adopt(makeSandbox("user-path"), (used) => used.cleanup());
		const server = cleanup.adopt(
			await startFakeModelServer({ turns: [...(options.turns ?? [{ text: "OK" }])] }),
			(used) => used.stop(),
		);
		writeMockModelsJson(box.agentDir, server, "openai-completions");
		const temporary = join(box.dir, "tmp");
		mkdirSync(temporary);
		const cwd = realpathSync(box.cwd);
		let opened = 0;
		// Awaited here: returning the promise would dispose of omo before the body has used it.
		return await body({
			dropPageCache,
			seedSession: (messages) => writeSession(box.sessionDir, cwd, messages),
			open: (sessionFile) => {
				const session = sessionFile === undefined ? [] : ["--session", sessionFile];
				return cleanup.use(
					new OmoTerminal({
						// An installed omo starts through /bin/sh: the launcher's second line picks the runtime.
						command: [
							"/bin/sh",
							this.#target.launcher,
							"--provider",
							"mock",
							"--model",
							"mock-model",
							...session,
						],
						cwd,
						env: { ...box.env, TMPDIR: temporary, TERM: "xterm-256color", COLORTERM: "truecolor" },
						home: box.dir,
						mode: this.#target.mode,
						traceDir: join(box.dir, `trace-${opened++}`),
						deadline: this.#deadline,
					}),
				);
			},
		});
	}
}
