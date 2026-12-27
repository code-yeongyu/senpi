import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { makeSandbox } from "../../.agents/skills/senpi-qa/scripts/lib/common.mjs";
import { startFakeModelServer } from "../../.agents/skills/senpi-qa/scripts/lib/fake-model-server.mjs";
import { writeMockModelsJson } from "../../.agents/skills/senpi-qa/scripts/lib/mock-loop-support.mjs";
import { readCellRuns } from "./cell-runs.ts";
import { BenchError, errorText } from "./errors.ts";
import { writeLargeSession } from "./large-session.ts";
import type { Measurement, ModelTurn, PathSession, PathTarget, Sample, SampleOptions } from "./path.ts";
import { runAsRoot } from "./privileged.ts";
import type { SampleRow } from "./report.ts";
import { RequestLog } from "./request-log.ts";
import { removeRuntimeSnapshots } from "./runtime-snapshots.ts";
import { writeSession } from "./seed-session.ts";
import { type Mode, OmoTerminal } from "./terminal.ts";

const DROP_PAGE_CACHE = "sync && echo 3 > /proc/sys/vm/drop_caches";

export interface BenchTarget {
	/** The omo checkout under test. */
	readonly omoRoot: string;
	/** The launcher script of the omo checkout under test. */
	readonly launcher: string;
	readonly mode: Mode;
}

function scripted(turns: readonly ModelTurn[]) {
	return turns.map((turn) => ({ ...turn, toolCalls: [...(turn.toolCalls ?? [])] }));
}

/** Collects the rows of one path over all its runs. */
export class BenchSession implements PathSession {
	readonly rows: SampleRow[] = [];
	readonly #target: BenchTarget;
	#run = 0;
	#side: string | undefined;
	#deadline = 0;

	constructor(target: BenchTarget) {
		this.#target = target;
	}

	get target(): PathTarget {
		return { omoRoot: this.#target.omoRoot, mode: this.#target.mode };
	}

	/** Begins run number `run`; samples that `limitMs` leaves no time for become failed rows. */
	startRun(run: number, limitMs: number, side?: string): void {
		this.#run = run;
		this.#side = side;
		this.#deadline = performance.now() + limitMs;
	}

	async sample(options: SampleOptions, body: (sample: Sample) => Promise<Measurement>): Promise<void> {
		const row = {
			variant: options.variant,
			run: this.#run,
			...(this.#side === undefined ? {} : { side: this.#side }),
		};
		try {
			if (performance.now() > this.#deadline) throw new BenchError("not started: this run used up its time limit");
			this.rows.push({ ...row, ok: true, ...(await this.#take(options, body)) });
		} catch (error) {
			this.rows.push({ ...row, ok: false, error: errorText(error) });
		}
	}

	async #take(options: SampleOptions, body: (sample: Sample) => Promise<Measurement>): Promise<Measurement> {
		await using cleanup = new AsyncDisposableStack();
		const box = cleanup.adopt(makeSandbox("user-path"), (used) => {
			used.cleanup();
			removeRuntimeSnapshots(this.#target.omoRoot, used.agentDir);
		});
		const server = cleanup.adopt(
			await startFakeModelServer({ turns: scripted(options.turns ?? [{ text: "OK" }]) }),
			(used) => used.stop(),
		);
		const requests = cleanup.use(new RequestLog(server));
		writeMockModelsJson(
			box.agentDir,
			server,
			"openai-completions",
			options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow },
		);
		const temporary = join(box.dir, "tmp");
		mkdirSync(temporary);
		const cwd = realpathSync(box.cwd);
		let opened = 0;
		// Awaited here: returning the promise would dispose of omo before the body has used it.
		return await body({
			cwd,
			cellRuns: () => readCellRuns(box.dir),
			dropPageCache: () => {
				runAsRoot("emptying the page cache for a cold sample", DROP_PAGE_CACHE);
			},
			seedSession: (messages) => writeSession(box.sessionDir, cwd, messages),
			seedLargeSession: (bytes) => writeLargeSession(box.sessionDir, cwd, bytes),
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
						requests,
						mode: this.#target.mode,
						traceDir: join(box.dir, `trace-${opened++}`),
						deadline: this.#deadline,
					}),
				);
			},
		});
	}
}
