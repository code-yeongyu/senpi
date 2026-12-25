/** The status command run in the repository, with the scanner's private index or the user's own. */
export function statusArgs(prefix: string, exclude: readonly string[], privateIndex: boolean): readonly string[] {
	const args: string[] = [];
	if (privateIndex) {
		args.push(
			"-c",
			"core.untrackedCache=true",
			"-c",
			"status.showUntrackedFiles=all",
			"-c",
			"core.splitIndex=false",
			"-c",
			"core.fsmonitor=false",
		);
	}
	args.push(
		"status",
		"--porcelain=v2",
		"--branch",
		"-z",
		"--untracked-files=all",
		"--no-renames",
		"--ignore-submodules=all",
		"--no-ahead-behind",
	);
	if (!(privateIndex && dropsPathspec(prefix))) args.push("--", ".", ...excludePathspecs(exclude));
	return args;
}

export function diffArgs(
	prefix: string,
	exclude: readonly string[],
	privateIndex: boolean,
	since: string,
	head: string,
): readonly string[] {
	const args: string[] = privateIndex
		? [
				"-c",
				"core.splitIndex=false",
				"-c",
				"core.fsmonitor=false",
				"diff",
				"--name-status",
				"-z",
				"--no-renames",
				since,
				head,
			]
		: ["diff", "--name-status", "-z", "--no-renames", since, head];
	if (!(privateIndex && dropsPathspec(prefix))) args.push("--", ".", ...excludePathspecs(exclude));
	return args;
}

/**
 * The whole repository is walked without a pathspec so git's untracked cache applies: measured 8 ms against 18 ms with
 * `-- .` at the repository root, even with exclusions; in a subfolder the pathspec is cheaper (7.5 ms against 8.7 ms).
 */
function dropsPathspec(prefix: string): boolean {
	return prefix === "";
}

/** Whether a repository-root path lies inside the workspace and outside every excluded subtree. */
export function inScanScope(path: string, prefix: string, exclude: readonly string[]): boolean {
	if (!path.startsWith(prefix)) return false;
	const relative = path.slice(prefix.length);
	return !exclude.some((entry) => relative === entry || relative.startsWith(`${entry}/`));
}

function excludePathspecs(exclude: readonly string[]): readonly string[] {
	return exclude.map((entry) => `:(exclude,literal)${entry}`);
}
