import { MachineOpError } from "@code-yeongyu/senpi-machine-ops";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import type { ExtensionAPI, ToolCallEventResult } from "../../types.ts";
import { extractPatchedPaths } from "../gpt-apply-patch/text.ts";
import { movedPathReason } from "./breadcrumb-trust.ts";
import { absoluteAsWritten, commandPaths } from "./command-paths.ts";
import { logGuardEvent } from "./guard-log.ts";
import { knownMove } from "./known-moves.ts";
import { CALL_DEADLINE_MS, createMovedPathProbe } from "./resolve-async.ts";
import { networkPathProblem } from "./network-paths.ts";
import { currentPathPlatform } from "./path-match.ts";
import { MOVED_PATH_TOOL_CLASSES } from "./tool-classes.ts";

/** Paths checked at once. Their lookups still run one after the other (`lookup-gate.ts`). */
const CHECK_BATCH = 16;
/** Strings an unclassified tool's arguments may hold; a call with more is refused as a whole, never scanned in part. */
const MAX_ARGUMENT_STRINGS = 4096;

interface Target {
	readonly path: string;
	/** A read-only target counts only when it is missing (the hint case). */
	readonly onlyIfMissing: boolean;
}

function allStrings(value: unknown, found: string[] = []): string[] {
	if (found.length > MAX_ARGUMENT_STRINGS) return found;
	if (typeof value === "string") found.push(value);
	else if (Array.isArray(value)) for (const item of value) allStrings(item, found);
	else if (typeof value === "object" && value !== null)
		for (const item of Object.values(value)) allStrings(item, found);
	return found;
}

function stringsOf(value: unknown): string[] {
	if (typeof value === "string") return [value];
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

/** The paths a call names, or `undefined` when it holds more text than is scanned. */
function targets(toolName: string, input: Record<string, unknown>, cwd: string): Target[] | undefined {
	const toolClass = MOVED_PATH_TOOL_CLASSES[toolName];
	const of = (paths: readonly string[], onlyIfMissing = false): Target[] =>
		paths.map((path) => ({ path: absoluteAsWritten(cwd, path), onlyIfMissing }));
	switch (toolClass?.kind) {
		case "patch":
			return of(extractPatchedPaths(stringsOf(input.input).join("\n")));
		case "command":
			return of([cwd, ...commandPaths(stringsOf(input[toolClass.field]).join("\n"), cwd)]);
		case "paths":
			return [
				...of(toolClass.write.flatMap((field) => stringsOf(input[field]))),
				...of(
					toolClass.read.flatMap((field) => stringsOf(input[field])),
					true,
				),
			];
		case undefined: {
			const strings = allStrings(input);
			return strings.length > MAX_ARGUMENT_STRINGS ? undefined : of(commandPaths(strings.join("\n"), cwd));
		}
		case "filesystem-policy":
		case "none":
			return [];
	}
}

const tooMuchTextReason = (): string =>
	`Could not check whether this call names a folder that moved: it holds more than ${MAX_ARGUMENT_STRINGS} text values. Nothing was run. Split it into smaller calls.`;

/** The refusal of a call because `path` could not be checked: where it moved, if an earlier call found out, else why. */
function uncheckedReason(path: string, why: string): string {
	const moved = knownMove(path);
	return moved
		? movedPathReason(moved)
		: `Could not check whether ${path} is in a folder that moved: ${why}. Nothing was run.`;
}

const failure = (error: unknown): string => {
	if (error instanceof MachineOpError) return error.message;
	const code = (error as { code?: unknown } | null)?.code;
	return `the lookup failed with ${typeof code === "string" ? code : String(error)}`;
};

/**
 * Why the call must not run, or `undefined` when it may. The one rule (senpi#9424): it may only when every path it names
 * was checked to the end within `CALL_DEADLINE_MS` and none has moved. There is no limit on the number of paths; one
 * that is not finished in time, or whose lookup fails, refuses the whole call.
 */
async function refusal(list: readonly Target[]): Promise<string | undefined> {
	const { resolve: whereMoved, exists, hasMovedFolder, waitsFor, close } = createMovedPathProbe();
	try {
		let network: Awaited<ReturnType<typeof networkPathProblem>>;
		try {
			network = await networkPathProblem(
				list.map(({ path }) => path),
				currentPathPlatform(),
				undefined,
				hasMovedFolder,
			);
		} catch (error) {
			return uncheckedReason(list[0]?.path ?? "", failure(error));
		}
		if (network) return uncheckedReason(network.path, network.why);
		const open = new Set(list);
		let moved: string | undefined;
		let failed: string | undefined;
		let stopped = false;
		const checkTarget = async (target: Target): Promise<void> => {
			try {
				if (!target.onlyIfMissing || !(await exists(target.path))) {
					const found = await whereMoved(target.path);
					if (found) moved ??= movedPathReason(found);
				}
			} catch (error) {
				failed ??= uncheckedReason(target.path, failure(error));
			}
			open.delete(target);
		};
		const checking = (async () => {
			for (let start = 0; start < list.length && !stopped && !moved && !failed; start += CHECK_BATCH)
				await Promise.all(list.slice(start, start + CHECK_BATCH).map(checkTarget));
		})();
		const timedOut = (await withResolutionDeadline(checking, CALL_DEADLINE_MS)) === RESOLUTION_TIMED_OUT;
		stopped = true;
		const stuck = waitsFor();
		if (moved || failed) return moved ?? failed;
		const unfinished = [...open].find(({ path }) => path === stuck) ?? [...open][0];
		if (!timedOut || !unfinished) return undefined;
		logGuardEvent("debug", "call_bound_reached", { bound: "deadline", count: String(list.length) });
		return uncheckedReason(
			unfinished.path,
			`the lookup of ${stuck ?? unfinished.path} did not finish within ${CALL_DEADLINE_MS / 1000} seconds, the time for all ${list.length} path(s) of the call`,
		);
	} finally {
		close();
	}
}

/**
 * Guards paths the OmO desktop moved with its data home (senpi#2898). File tools go through the filesystem
 * policy: a write into a moved prefix is denied, and a read of a moved path that is gone is denied with its
 * new location instead of ENOENT. Every other tool that names paths is stopped by a blocking `tool_call`
 * handler, which also sees calls a codemode script makes through `ctx.executeTool()`.
 */
export default function movedPathGuardExtension(pi: ExtensionAPI): void {
	pi.registerFilesystemPolicy({
		check: async ({ operation, canonicalPath }) => {
			const reason = await refusal([{ path: canonicalPath, onlyIfMissing: operation !== "write" }]);
			return reason === undefined ? { allow: true } : { allow: false, reason };
		},
	});

	pi.on("tool_call", async (event, ctx): Promise<ToolCallEventResult | undefined> => {
		const named = targets(event.toolName, event.input, ctx.cwd);
		const reason = named ? await refusal(named) : tooMuchTextReason();
		return reason === undefined ? undefined : { block: true, reason };
	});
}
