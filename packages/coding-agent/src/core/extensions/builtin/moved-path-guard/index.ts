import { resolve } from "node:path";
import { RESOLUTION_TIMED_OUT, withResolutionDeadline } from "../../../tools/bounded-realpath.ts";
import type { ExtensionAPI, ToolCallEventResult } from "../../types.ts";
import { extractPatchedPaths } from "../gpt-apply-patch/text.ts";
import { type MovedPath, movedPathReason, unverifiedPathReason } from "./breadcrumb-trust.ts";
import { commandPaths } from "./command-paths.ts";
import { logGuardEvent } from "./guard-log.ts";
import { currentPathPlatform } from "./path-match.ts";
import { maybeLinked, withoutSystemLinks } from "./link-check.ts";
import { knownMove, knownPrefixKeys, looksMoved, underLegacyRoot, underTrustedRoot } from "./known-moves.ts";
import {
	createMovedPathProbe,
	homeSpellingsAsync,
	type MovedPathProbe,
	pathExists,
	STEP_DEADLINE_MS,
} from "./resolve-async.ts";
import { MOVED_PATH_TOOL_CLASSES } from "./tool-classes.ts";

/**
 * Bounds on one call's check (senpi#2898): at most `MAX_PROBED_PATHS` paths get filesystem resolution, within
 * `CALL_DEADLINE_MS`. Neither fails open: paths past the cap, and every path when the deadline passes, are still
 * refused by text when they lie under a prefix of a breadcrumb trusted earlier in this process. A path under a legacy
 * data root, or through a symlink, that no trusted breadcrumb covers yet is checked once more and refused if that does not finish either
 * (senpi#9424), so the worst case for such a path is two call deadlines.
 */
const MAX_PROBED_PATHS = 64;
const CALL_DEADLINE_MS = 4 * STEP_DEADLINE_MS;
/** Paths the repeat check resolves at once: enough to share the wait, few enough that queueing causes no step timeout. */
const RECHECK_BATCH = 16;
/** Strings an unclassified tool's arguments contribute; text scanning only, no filesystem work per string. */
const MAX_ARGUMENT_STRINGS = 4096;

interface Target {
	readonly path: string;
	/** A read-only target counts only when it is missing (the hint case). */
	readonly onlyIfMissing: boolean;
}

function allStrings(value: unknown, found: string[] = []): string[] {
	if (found.length >= MAX_ARGUMENT_STRINGS) return found;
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

function targets(toolName: string, input: Record<string, unknown>, cwd: string): Target[] {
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
		case undefined:
			return of(commandPaths(allStrings(input).join("\n"), cwd));
		case "filesystem-policy":
		case "none":
			return [];
	}
}

function firstKnownMove(list: readonly Target[], probe: MovedPathProbe): MovedPath | undefined {
	for (const target of list) {
		if (probe.cleared(target.path)) continue;
		const moved = knownMove(target.path);
		if (moved) return moved;
	}
	return undefined;
}

/**
 * The targets whose missing answer could hide a move: no trusted breadcrumb covers them, and they lie under a legacy
 * root or go through a symlink that was not resolved and may lead into one (senpi#9430).
 */
async function unverifiedTargets(
	list: readonly Target[],
	settled: ReadonlySet<Target>,
	probe: MovedPathProbe,
): Promise<Target[]> {
	const open = list.filter(
		(target) => !settled.has(target) && !probe.cleared(target.path) && !underTrustedRoot(target.path),
	);
	if (open.length === 0) return [];
	const homes = await homeSpellingsAsync();
	const platform = currentPathPlatform();
	const legacy = (path: string) =>
		[...probe.spellings(path), withoutSystemLinks(path, platform)].some((spelling) =>
			underLegacyRoot(spelling, homes, platform),
		);
	const unresolved = open
		.map(({ path }) => path)
		.filter((path) => probe.spellings(path).length === 1 && !legacy(path));
	const linked = await maybeLinked(unresolved, platform, STEP_DEADLINE_MS);
	return open.filter(({ path }) => legacy(path) || linked.has(path));
}

/** The one repeat check of targets the first check could not verify; whatever stays unknown is refused. */
async function recheck(list: readonly Target[]): Promise<string | undefined> {
	const probe = createMovedPathProbe();
	const check = async ({ path, onlyIfMissing }: Target): Promise<string | undefined> => {
		if (onlyIfMissing && (await pathExists(path))) return undefined;
		const moved = await probe.resolve(path);
		if (moved) return movedPathReason(moved);
		return probe.verified(path) ? undefined : unverifiedPathReason(path);
	};
	const checking = (async () => {
		for (let start = 0; start < list.length && !probe.stopped; start += RECHECK_BATCH) {
			const reasons = await Promise.all(list.slice(start, start + RECHECK_BATCH).map(check));
			const reason = reasons.find((found) => found !== undefined);
			if (reason !== undefined) return reason;
		}
		return undefined;
	})();
	const result = await withResolutionDeadline(checking, CALL_DEADLINE_MS);
	if (result !== RESOLUTION_TIMED_OUT) return result;
	probe.stop();
	return unverifiedPathReason((list[0] as Target).path);
}

/** Why the call must not run, or `undefined` when it may. */
async function refusal(list: readonly Target[]): Promise<string | undefined> {
	// Probe order: targets under a listed prefix trusted earlier, then ones only under a legacy root, then the rest, so
	// unlisted legacy paths cannot push a known prefix (re-used or moved) past the probe budget.
	const rank = (target: Target) => (knownPrefixKeys(target.path).length > 0 ? 0 : looksMoved(target.path) ? 1 : 2);
	const ordered = list
		.map((target) => ({ target, rank: rank(target) }))
		.sort((a, b) => a.rank - b.rank)
		.map((entry) => entry.target);
	const probe = createMovedPathProbe();
	const unprobed: Target[] = [];
	const settled = new Set<Target>();
	let probes = 0;
	const probing = (async () => {
		for (const target of ordered) {
			if (probe.stopped) return undefined;
			// One decision per listed prefix: a prefix found re-used clears every later target under it, at no cost.
			if (probe.cleared(target.path)) continue;
			if (probes >= MAX_PROBED_PATHS) {
				unprobed.push(target);
				continue;
			}
			probes++;
			if (target.onlyIfMissing && (await pathExists(target.path))) {
				settled.add(target);
				continue;
			}
			const moved = await probe.resolve(target.path);
			if (moved) return moved;
			if (probe.verified(target.path)) settled.add(target);
		}
		return undefined;
	})();
	const result = await withResolutionDeadline(probing, CALL_DEADLINE_MS);
	if (result === RESOLUTION_TIMED_OUT) probe.stop();
	if (probe.timedOut) logGuardEvent("debug", "call_bound_reached", { bound: "step", count: String(ordered.length) });
	if (unprobed.length > 0)
		logGuardEvent("debug", "call_bound_reached", { bound: "paths", count: String(ordered.length) });
	// After any step timeout the probed targets' answers are incomplete too, so all of them get the text check.
	if (result === RESOLUTION_TIMED_OUT)
		logGuardEvent("debug", "call_bound_reached", { bound: "deadline", count: String(ordered.length) });
	const moved =
		result === RESOLUTION_TIMED_OUT
			? firstKnownMove(ordered, probe)
			: (result ?? firstKnownMove(probe.timedOut ? ordered : unprobed, probe));
	if (moved) return movedPathReason(moved);
	const open = await unverifiedTargets(ordered, settled, probe);
	return open.length > 0 ? recheck(open) : undefined;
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
		const reason = await refusal(targets(event.toolName, event.input, ctx.cwd));
		return reason === undefined ? undefined : { block: true, reason };
	});
}
