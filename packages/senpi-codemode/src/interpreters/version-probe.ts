import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ProbeRunOutcome } from "./probe-cache.ts";

const execFileAsync = promisify(execFile);

// A warm interpreter answers `--version` in well under a second. The budget is
// per attempt: a cold first start (an AV scan of a fresh python.exe on Windows,
// #16652) can exceed it once, so a timed-out probe gets exactly one re-probe,
// which then hits warm caches. Any other failure is final. The worst case per
// candidate is therefore two budgets.
const probeTimeoutMs = 3_000;

export interface ExecFileProbeOptions {
	readonly timeoutMs: number;
}
export type ExecFileProbe = (
	command: string,
	args: readonly string[],
	options: ExecFileProbeOptions,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

/** Thrown by an {@link ExecFileProbe} whose child was killed at its time budget. */
export class ProbeTimeoutError extends Error {
	readonly timeoutMs: number;

	constructor(timeoutMs: number) {
		super(`version probe timed out after ${timeoutMs} ms`);
		this.timeoutMs = timeoutMs;
		this.name = "ProbeTimeoutError";
	}
}

/** execFile reports its own timeout kill as `killed` with a signal and no error code. */
export function isExecFileTimeout(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const killed = "killed" in error && error.killed === true;
	const signal = "signal" in error && typeof error.signal === "string";
	const code = "code" in error && typeof error.code === "string";
	return killed && signal && !code;
}

export async function defaultExecFileProbe(
	command: string,
	args: readonly string[],
	options: ExecFileProbeOptions,
): Promise<{ readonly stdout: string; readonly stderr: string }> {
	try {
		// `timeout` makes execFile kill the child itself, so no probe process outlives its budget.
		const result = await execFileAsync(command, [...args], { timeout: options.timeoutMs });
		return { stdout: String(result.stdout), stderr: String(result.stderr) };
	} catch (error) {
		if (isExecFileTimeout(error)) throw new ProbeTimeoutError(options.timeoutMs);
		throw error;
	}
}

export async function runVersionProbe(
	label: string,
	command: string,
	args: readonly string[],
	probe: ExecFileProbe,
): Promise<ProbeRunOutcome> {
	const attempt = () => probe(command, [...args, "--version"], { timeoutMs: probeTimeoutMs });
	try {
		const result = await attempt().catch((error: unknown) => {
			if (error instanceof ProbeTimeoutError) return attempt();
			throw error;
		});
		const version = parseVersion(`${result.stdout}\n${result.stderr}`);
		if (version === null) return { ok: false, detail: "did not report a Python version" };
		if (label === "python" && belowPythonMinimum(version)) {
			return {
				ok: false,
				detail: `is Python ${version}; the Python kernel needs Python ${minimumPython.join(".")} or newer`,
				belowMinimum: true,
			};
		}
		return { ok: true, version };
	} catch (error) {
		if (error instanceof ProbeTimeoutError) {
			return { ok: false, detail: `${label} ${error.message}`, timedOut: true };
		}
		const detail = error instanceof Error ? error.message.split("\n")[0] : String(error);
		return { ok: false, detail: `could not run (${detail})` };
	}
}

// senpi#8868: the Python kernel's permission layer relies on 3.10+ stdlib internals (importlib.readers, and pathlib
// calling os functions directly; 3.9's pathlib goes through an accessor that bypasses the interposed os functions).
export const minimumPython = [3, 10] as const;

// senpi#9929: Python 3.10 stays supported, but it gets no upstream updates since October 2026. A detected 3.10 is
// used only when no newer Python is found, and it carries a one-line notice.
const newestEndOfLifePython = [3, 10] as const;

/** Only for versions at or above {@link minimumPython}; older ones are refused before this runs. */
export function pythonEndOfLifeNotice(label: string, version: string, advice: string): string | undefined {
	const [major = 0, minor = 0] = version.split(".").map(Number);
	if (belowPythonMinimum(version)) return undefined;
	if (major !== newestEndOfLifePython[0] || minor > newestEndOfLifePython[1]) return undefined;
	return `${label} is Python ${version}, which no longer gets upstream updates; ${advice}`;
}

const newerPython = `Python 3.${newestEndOfLifePython[1] + 1} or newer`;
export const detectedPythonAdvice = `install ${newerPython}, or set languages.pyInterpreter`;
export const configuredPythonAdvice = `point languages.pyInterpreter at ${newerPython}`;

function belowPythonMinimum(version: string): boolean {
	const [major = 0, minor = 0] = version.split(".").map(Number);
	return major < minimumPython[0] || (major === minimumPython[0] && minor < minimumPython[1]);
}

function parseVersion(output: string): string | null {
	return /(?:Python|ruby|julia)\s+(?:version\s+)?v?(\d+(?:\.\d+){1,3})/i.exec(output.trim())?.[1] ?? null;
}
