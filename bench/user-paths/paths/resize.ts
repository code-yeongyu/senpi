import { readdirSync, readlinkSync } from "node:fs";
import { BenchError } from "../errors.ts";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import type { Screen } from "../terminal.ts";
import { openWholeTranscript, TRANSCRIPT, turnsOn } from "../whole-transcript.ts";

/** The driver's screen is 120 columns wide, so 120 is the widest omo may draw. */
const WIDTHS = [80, 120, 80, 120, 80, 120] as const;
const LAST_TURN = TRANSCRIPT / 2;
/** The seeded sentence that fits in 120 columns and not in 80. */
const SENTENCE = `Item ${LAST_TURN} is handled by `;
const SENTENCE_END = "returns:";

interface OmoTty {
	readonly device: string;
	readonly pids: readonly number[];
}

/** The target of a /proc link, or undefined for a process that has ended or belongs to someone else. */
function linkOf(pid: string, name: string): string | undefined {
	try {
		return readlinkSync(`/proc/${pid}/${name}`);
	} catch (error) {
		if (error instanceof Error && "code" in error && ["ENOENT", "ESRCH", "EACCES"].includes(String(error.code))) {
			return undefined;
		}
		throw error;
	}
}

function ttyOf(cwd: string): OmoTty {
	const onTerminal = readdirSync("/proc")
		.filter((name) => /^\d+$/.test(name) && linkOf(name, "cwd") === cwd)
		.map((name) => ({ pid: Number(name), device: linkOf(name, "fd/0") ?? "" }))
		.filter(({ device }) => device.startsWith("/dev/pts/"));
	const [first] = onTerminal;
	if (first === undefined) throw new BenchError(`no process in ${cwd} has a terminal`);
	return { device: first.device, pids: onTerminal.map(({ pid }) => pid) };
}

/**
 * Sets the terminal's width and returns the moment omo was told. A kernel tells the foreground processes of a terminal
 * itself, but Bun.Terminal starts omo without making the terminal its controlling one, so the signal is sent here.
 */
function setWidth(tty: OmoTty, columns: number): number {
	const result = Bun.spawnSync(["stty", "-F", tty.device, "cols", String(columns)]);
	if (!result.success) throw new BenchError(`stty could not set ${columns} columns: ${result.stderr}`);
	const at = performance.now();
	for (const pid of tty.pids) process.kill(pid, "SIGWINCH");
	return at;
}

/** Whether the composer spans `columns` and the last answer is wrapped to that width. */
function fits(screen: Screen, columns: number): boolean {
	const rows: readonly string[] = screen.rows().map((row: string) => row.trimEnd());
	const border = rows.findLast((row) => /^─+$/.test(row));
	const sentence = rows.find((row) => row.includes(SENTENCE));
	if (border?.length !== columns || sentence === undefined) return false;
	return sentence.endsWith(SENTENCE_END) === (columns === 120) && turnsOn(screen).at(-1) === LAST_TURN;
}

async function resize(sample: Sample): Promise<Measurement> {
	const omo = await openWholeTranscript(sample, "regular");
	const tty = ttyOf(sample.cwd);
	const from = omo.mark();
	const wallMs: number[] = [];
	for (const columns of WIDTHS) {
		await omo.quiet();
		const toldAt = setWidth(tty, columns);
		let frame = "";
		const settledAt = await omo.waitFor(`${columns} columns`, (screen) => {
			frame = screen.rows().join("\n");
			return fits(screen, columns);
		});
		wallMs.push(settledAt - toldAt);
		await omo.idle();
		await omo.waitFor(
			`the same frame once idle at ${columns} columns`,
			(screen) => screen.rows().join("\n") === frame,
		);
	}
	return omo.measure(from, wallMs);
}

export const path: PathDefinition = {
	id: "resize",
	rank: 7,
	ranked: "Long transcript scroll and resize",
	action:
		"Change the terminal width between 120 and 80 columns: size-change signal sent until the frame with the transcript wrapped to the new width is read, which nothing changes afterwards",
	run: (session) => session.sample({ variant: `${TRANSCRIPT}-messages` }, resize),
};
