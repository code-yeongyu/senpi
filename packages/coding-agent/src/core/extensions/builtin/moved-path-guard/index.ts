import type { ExtensionAPI, ToolCallEventResult } from "../../types.ts";
import { extractPatchedPaths } from "../gpt-apply-patch/text.ts";
import { movedPathReason } from "./breadcrumb-trust.ts";
import { absoluteAsWritten, commandPaths, isOwnStream } from "./command-paths.ts";
import { knownMove } from "./known-moves.ts";
import { logGuardEvent } from "./guard-log.ts";
import { LookupTimeout, lookupFailure } from "./lookups.ts";
import { createMovedPathProbe } from "./resolve-async.ts";
import { networkPathProblem } from "./network-paths.ts";
import { MOVED_PATH_TOOL_CLASSES } from "./tool-classes.ts";

/** Paths checked at once. Their lookups still run one after the other (`lookup-gate.ts`). */
const CHECK_BATCH = 16;
/** Strings an unclassified tool's arguments may hold; a call with more is refused as a whole, never scanned in part. */
const MAX_ARGUMENT_STRINGS = 4096;

interface Target {
	readonly path: string;
	/** A read-only target counts only when it is missing (the hint case). */
	readonly onlyIfMissing: boolean;
	/** The path may be plain text, see `CommandPath`. */
	readonly guess?: boolean;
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
	const named = (text: string, isCommand: boolean): Target[] =>
		commandPaths(text, cwd)
			.filter(({ path }) => !isOwnStream(path))
			.map(({ path, guess }) => ({
				path: absoluteAsWritten(cwd, path),
				onlyIfMissing: false,
				guess: guess || !isCommand,
			}));
	switch (toolClass?.kind) {
		case "patch":
			return of(extractPatchedPaths(stringsOf(input.input).join("\n")));
		case "command":
			return [...of([cwd]), ...named(stringsOf(input[toolClass.field]).join("\n"), true)];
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
			return strings.length > MAX_ARGUMENT_STRINGS ? undefined : named(strings.join("\n"), false);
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

const STOPPED = "The call was stopped before its paths were checked.";

/**
 * Why the call must not run, or `undefined` when it may. The one rule (senpi#9424): it may only when every path it names
 * was checked to the end and none has moved. There is no limit on the number of paths nor on the time all of them take
 * (senpi#9549); one whose lookup fails or does not answer refuses the whole call.
 */
async function refusal(list: readonly Target[], signal?: AbortSignal): Promise<string | undefined> {
	if (signal?.aborted) return STOPPED;
	const { resolve: whereMoved, exists, hasMovedFolder, close } = createMovedPathProbe();
	let stop = (): void => {};
	const stopped = new Promise<void>((resolve) => {
		stop = resolve;
	});
	signal?.addEventListener("abort", stop, { once: true });
	try {
		const network = await Promise.race([
			networkPathProblem(
				list.map(({ path }) => path),
				hasMovedFolder,
			),
			stopped,
		]);
		if (signal?.aborted) return STOPPED;
		if (network) return uncheckedReason(network.path, network.why);
		let moved: string | undefined;
		let failed: string | undefined;
		const checkTarget = async (target: Target): Promise<void> => {
			try {
				if (!target.onlyIfMissing || !(await exists(target.path))) {
					const found = await whereMoved(target.path, target.guess);
					if (found) moved ??= movedPathReason(found);
				}
			} catch (error) {
				if (error instanceof LookupTimeout) logGuardEvent("debug", "call_bound_reached", { bound: "deadline" });
				failed ??= uncheckedReason(target.path, lookupFailure(error));
				// The call is refused whatever the others say, and each of them may still wait for a lookup.
				stop();
			}
		};
		const checking = (async () => {
			for (let start = 0; start < list.length && !signal?.aborted && !moved && !failed; start += CHECK_BATCH)
				await Promise.all(list.slice(start, start + CHECK_BATCH).map(checkTarget));
		})();
		await Promise.race([checking, stopped]);
		return moved ?? failed ?? (signal?.aborted ? STOPPED : undefined);
	} finally {
		signal?.removeEventListener("abort", stop);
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
		const reason = named ? await refusal(named, ctx.signal) : tooMuchTextReason();
		return reason === undefined ? undefined : { block: true, reason };
	});
}
