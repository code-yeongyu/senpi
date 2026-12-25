import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import type { BundledShellResult } from "../../src/harness/env/windows-bash.ts";

const PLATFORMS = ["win32", "posix"] as const;
const PATH_STATES = ["unset", "ok", "missing"] as const;
const FLAGS = ["yes", "no"] as const;
const PATH_BASHES = ["none", "real", "wsl", "wsl-empty"] as const;
const BUNDLED = ["absent", "ok", "corrupt"] as const;
const MODES = ["auto", "bundled"] as const;
const PATH_MORE = ["real", "alias", "alias-real"] as const;

export type ModelCaller = "tool" | "harness" | "kernel" | "config";
export interface MachineFacts {
	readonly platform: (typeof PLATFORMS)[number];
	readonly custom: (typeof PATH_STATES)[number];
	readonly override: (typeof PATH_STATES)[number];
	readonly gitBash: (typeof FLAGS)[number];
	readonly pathBash: (typeof PATH_BASHES)[number];
	readonly bundled: (typeof BUNDLED)[number];
	readonly mode: (typeof MODES)[number];
}
export interface WhereMatchFacts extends MachineFacts {
	readonly pathMore: (typeof PATH_MORE)[number];
}

interface ModelAnswer {
	readonly expected: string;
	/** The way out the error lists first: "reinstall", "git", or "none" when it lists no options. */
	readonly firstOption: string;
}

// The checked model itself answers, so a changed next() fails the callers instead of a stale copy passing them.
const model = readFileSync(new URL("../../../../specs/tla/shell-resolve.tla.ts", import.meta.url), "utf8");
const modelNext = new Function(
	"facts",
	`${stripTypeScriptTypes(model.replace(/^export /gm, ""))}
	;({ caller, platform, custom, override, gitBash, pathBash, bundled, mode } = facts);
	pathMore = facts.pathMore ?? "none";
	const expected = next();
	return { expected, firstOption: firstOption(expected) };`,
) as (
	facts: MachineFacts & { readonly caller: ModelCaller; readonly pathMore?: WhereMatchFacts["pathMore"] },
) => ModelAnswer;

/** Every machine the model covers, with the answer its next() gives this caller. */
export function modelAnswers(caller: ModelCaller): (ModelAnswer & { readonly facts: MachineFacts })[] {
	const machines = PLATFORMS.flatMap((platform) =>
		PATH_STATES.flatMap((custom) =>
			PATH_STATES.flatMap((override) =>
				FLAGS.flatMap((gitBash) =>
					PATH_BASHES.flatMap((pathBash) =>
						BUNDLED.flatMap((bundled) =>
							MODES.map((mode) => ({ platform, custom, override, gitBash, pathBash, bundled, mode })),
						),
					),
				),
			),
		),
	);
	return machines.map((facts) => ({ facts, ...modelNext({ ...facts, caller }) }));
}

/**
 * Windows machines whose PATH lookup lists several bash.exe matches: the WSL launcher first, then the Store's
 * WindowsApps alias and/or a real bash later on PATH.
 */
export function whereMatchAnswers(caller: ModelCaller): (ModelAnswer & { readonly facts: WhereMatchFacts })[] {
	const machines = FLAGS.flatMap((gitBash) =>
		(["wsl", "wsl-empty"] as const).flatMap((pathBash) =>
			PATH_MORE.flatMap((pathMore) =>
				BUNDLED.flatMap((bundled) =>
					MODES.map((mode) => ({
						platform: "win32" as const,
						custom: "unset" as const,
						override: "unset" as const,
						gitBash,
						pathBash,
						bundled,
						mode,
						pathMore,
					})),
				),
			),
		),
	);
	return machines.map((facts) => ({ facts, ...modelNext({ ...facts, caller }) }));
}

/**
 * Whether the resolver reads the WSL distribution from the registry: only a WSL launcher that no earlier shell beats,
 * in auto mode, for a caller that may use the bundled shell. A config command keeps the launcher without asking.
 */
export function mayAskWsl(
	{
		platform,
		custom,
		override,
		gitBash,
		pathBash,
		mode,
		pathMore = "none",
	}: MachineFacts & {
		readonly pathMore?: WhereMatchFacts["pathMore"] | "none";
	},
	caller: ModelCaller,
): boolean {
	if (platform !== "win32" || mode !== "auto" || gitBash === "yes") return false;
	if (pathMore === "real" || pathMore === "alias-real") return false;
	if (pathBash !== "wsl" && pathBash !== "wsl-empty") return false;
	if (caller === "config" || caller === "kernel") return false;
	return caller === "harness" ? custom === "unset" : custom === "unset" && override === "unset";
}

export const BUNDLED_DIR = String.raw`C:\senpi\native\shell\win32-x64`;
export const BUNDLED_BASH = String.raw`${BUNDLED_DIR}\bash.exe`;

/** What the shared locator reports for each bundled state; a refused start is the model's "corrupt". */
export function bundledShellIn(state: MachineFacts["bundled"]): BundledShellResult {
	if (state === "absent")
		return {
			kind: "missing",
			searched: [BUNDLED_DIR, "@code-yeongyu/senpi-shell-win32-x64"],
			install: "npm",
		};
	if (state === "corrupt")
		return {
			kind: "invalid",
			dir: BUNDLED_DIR,
			reason: "refused to start (EACCES)",
			install: "unpacking",
			blocked: true,
		};
	const files = { "bash.exe": { size: 1 }, "sh.exe": { size: 1 }, "tools/timeout.exe": { size: 1 } };
	return {
		kind: "found",
		dir: BUNDLED_DIR,
		bash: BUNDLED_BASH,
		sh: String.raw`${BUNDLED_DIR}\sh.exe`,
		manifest: { target: "win32-x64", files },
	};
}
