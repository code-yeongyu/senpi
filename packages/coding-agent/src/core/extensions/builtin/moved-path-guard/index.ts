import { resolve } from "node:path";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import type { ExtensionAPI, ToolCallEventResult } from "../../types.ts";
import { extractPatchedPaths } from "../gpt-apply-patch/text.ts";
import { type MovedPath, movedPathReason } from "./breadcrumb-trust.ts";
import { commandPaths } from "./command-paths.ts";
import { logGuardEvent } from "./guard-log.ts";
import { knownMove } from "./known-moves.ts";
import { createMovedPathProbe, type PathCheck, pathExists, STEP_DEADLINE_MS } from "./resolve-async.ts";
import { MOVED_PATH_TOOL_CLASSES } from "./tool-classes.ts";

/**
 * The one rule (senpi#9424): a call runs only when the check of every path it names got all its answers. A path whose
 * check is incomplete is checked once more, and refused when that is incomplete too, whatever the cause: a lookup that
 * timed out or failed, a symlink that was not resolved, or more paths than fit into `CALL_DEADLINE_MS`. So one call waits for at
 * most `CHECK_ATTEMPTS` deadlines.
 */
const CALL_DEADLINE_MS = 4 * STEP_DEADLINE_MS;
const CHECK_ATTEMPTS = 2;
/** Paths checked at once: enough to share the wait, few enough that queueing causes no step timeout. */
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
		paths.map((path) => ({ path: resolve(cwd, path), onlyIfMissing }));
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

type Unknown = NonNullable<PathCheck["unknown"]> | "not-reached";

interface OpenTarget {
	readonly target: Target;
	readonly why: Unknown;
}

/** One attempt: the first complete finding of a move, else the targets whose check stayed incomplete. */
async function checkOnce(
	list: readonly Target[],
): Promise<{ readonly moved: MovedPath | undefined; readonly open: OpenTarget[] }> {
	const probe = createMovedPathProbe();
	const open = new Map<Target, Unknown>(list.map((target) => [target, "not-reached"]));
	let moved: MovedPath | undefined;
	const checkTarget = async (target: Target): Promise<void> => {
		if (target.onlyIfMissing) {
			const exists = await withResolutionDeadline(pathExists(target.path), STEP_DEADLINE_MS).catch(
				// Not an answer: the path then counts as missing and gets the full check.
				() => undefined,
			);
			if (exists === true) {
				open.delete(target);
				return;
			}
		}
		const found = await probe.check(target.path);
		if (probe.stopped) return;
		if (found.unknown !== undefined) open.set(target, found.unknown);
		else if (found.moved) moved ??= found.moved;
		else open.delete(target);
	};
	const checking = (async () => {
		for (let start = 0; start < list.length && !probe.stopped && !moved; start += CHECK_BATCH)
			await Promise.all(list.slice(start, start + CHECK_BATCH).map(checkTarget));
	})();
	const count = String(list.length);
	if ((await withResolutionDeadline(checking, CALL_DEADLINE_MS)) === RESOLUTION_TIMED_OUT) {
		probe.stop();
		logGuardEvent("debug", "call_bound_reached", { bound: "deadline", count });
	}
	if (probe.timedOut) logGuardEvent("debug", "call_bound_reached", { bound: "step", count });
	return { moved, open: [...open].map(([target, why]) => ({ target, why })) };
}

const UNKNOWN_REASONS: Readonly<Record<Unknown, string>> = {
	location: "where it leads, through a symlink or otherwise, could not be resolved",
	lookup: "a lookup in one of its folders failed or did not finish in time",
	"not-reached": "the call names more paths than could be checked in time",
};

const TOO_MUCH_TEXT_REASON = `Could not check whether this call names a folder that moved: it holds more than ${MAX_ARGUMENT_STRINGS} text values. Nothing was run. Split it into smaller calls.`;

/** Why the call must not run, or `undefined` when every path it names was checked and none has moved. */
async function refusal(list: readonly Target[]): Promise<string | undefined> {
	let open: OpenTarget[] = list.map((target) => ({ target, why: "not-reached" }));
	for (let attempt = 0; attempt < CHECK_ATTEMPTS && open.length > 0; attempt++) {
		const result = await checkOnce(open.map(({ target }) => target));
		if (result.moved) return movedPathReason(result.moved);
		open = result.open;
	}
	const [first] = open;
	if (!first) return undefined;
	for (const { target } of open) {
		const moved = knownMove(target.path);
		if (moved) return movedPathReason(moved);
	}
	return `Could not check whether ${first.target.path} is in a folder that moved: ${UNKNOWN_REASONS[first.why]}. Nothing was run. Try again${first.why === "not-reached" ? " with fewer paths" : ""}.`;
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
		const reason = named ? await refusal(named) : TOO_MUCH_TEXT_REASON;
		return reason === undefined ? undefined : { block: true, reason };
	});
}
