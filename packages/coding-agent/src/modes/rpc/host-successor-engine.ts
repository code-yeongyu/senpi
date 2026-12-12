/**
 * The engine a handoff's successor runs, read from the binary itself before it is spawned (senpi#7044).
 *
 * A requester used to state its OWN build as the successor's engine, but what it spawns is whatever its launch names:
 * the install on disk now (an upgrade or a rollback may have replaced it since this process started), or, in an idle
 * handover, the runtime of the CLI that asked. So the launch is asked first, with the report-only supervisor argv
 * (`REPORT_ENGINE_FLAG`): the program prints the engine it runs, the same `{ text, ordinal }` it would answer
 * `get_protocol_info` with, and starts nothing. A binary that cannot answer (one from before the flag exits 2, a broken
 * install, a timeout) leaves the engine unknown, and an unknown engine is never ordered: the handoff is refused like an
 * older one unless the operator allows the downgrade.
 */
import { spawn } from "node:child_process";
import type { EngineBuildIdentity } from "../../core/engine-build-identity.ts";
import { parseWireEngine } from "./host-handoff-admission.ts";
import { REPORT_ENGINE_FLAG } from "./host-lifecycle-launch.ts";

/** A bound on the report: a binary that boots its CLI preamble first still answers well inside it. */
const REPORT_TIMEOUT_MS = 15_000;
/** More output than one identity line is not an answer. */
const REPORT_MAX_BYTES = 4_096;

/** The successor launch, as `startSuccessor` builds it from supervisor argv. */
type LaunchFor = (args: readonly string[]) => { readonly command: string; readonly args: readonly string[] };

/** The engine the binary `launch` starts reports for itself, or `undefined` when it gives no usable answer. */
export function readSuccessorEngine(
	launch: LaunchFor,
	env: Readonly<Record<string, string | null>> | undefined,
	timeoutMs: number = REPORT_TIMEOUT_MS,
): Promise<EngineBuildIdentity | undefined> {
	const { command, args } = launch([REPORT_ENGINE_FLAG]);
	return new Promise((resolve) => {
		let output = "";
		let settled = false;
		const finish = (engine: EngineBuildIdentity | undefined): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(engine);
		};
		const child = spawn(command, [...args], {
			env: reportEnvironment(env),
			stdio: ["ignore", "pipe", "ignore"],
			windowsHide: true,
		});
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			finish(undefined);
		}, timeoutMs);
		child.stdout.on("data", (chunk: Buffer) => {
			output += chunk.toString("utf8");
			if (output.length > REPORT_MAX_BYTES) {
				child.kill("SIGKILL");
				finish(undefined);
			}
		});
		child.once("error", () => finish(undefined));
		child.once("close", (code) => finish(code === 0 ? parseReport(output) : undefined));
	});
}

/** The last line of the report, parsed as the wire engine `{ text, ordinal }`. */
function parseReport(output: string): EngineBuildIdentity | undefined {
	const line = output.trim().split("\n").at(-1);
	if (line === undefined || line === "") return undefined;
	try {
		return parseWireEngine(JSON.parse(line)) ?? undefined;
	} catch {
		return undefined;
	}
}

/** This process's environment with the successor's overrides applied; `null` removes a name. */
function reportEnvironment(env: Readonly<Record<string, string | null>> | undefined): NodeJS.ProcessEnv {
	const merged: NodeJS.ProcessEnv = { ...process.env };
	for (const [name, value] of Object.entries(env ?? {})) {
		if (value === null) delete merged[name];
		else merged[name] = value;
	}
	return merged;
}
