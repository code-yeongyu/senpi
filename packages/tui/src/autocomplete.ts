import { spawn } from "child_process";
import { readdirSync, statSync } from "fs";
import { homedir } from "os";
import { basename, dirname, join } from "path";
import {
	findDollarSkillMentions,
	getDollarInvocationContext,
	getDollarInvocationSuggestions,
	knownSkillNames,
} from "./dollar-invocation-autocomplete.ts";
import { getSlashCommandSuggestions, isSlashNamespaceItem } from "./slash-command-autocomplete.ts";
import { autocompleteBoundaryRegex, autocompleteSeparatorRegex } from "./utils.ts";

const PATH_DELIMITERS = new Set([" ", "\t", '"', "'", "="]);
const tokenStartRegex = new RegExp(`${autocompleteBoundaryRegex.source}$`, "u");
// Opening wrappers that may precede a path in prose, mapped to their closing counterpart.
const PATH_WRAPPERS: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">", "`": "`" };

function toDisplayPath(value: string): string {
	return value.replace(/\\/g, "/");
}

function escapeRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildFdPathQuery(query: string): string {
	const normalized = toDisplayPath(query);
	if (!normalized.includes("/")) {
		return normalized;
	}

	const hasTrailingSeparator = normalized.endsWith("/");
	const trimmed = normalized.replace(/^\/+|\/+$/g, "");
	if (!trimmed) {
		return normalized;
	}

	const separatorPattern = "[\\\\/]";
	const segments = trimmed
		.split("/")
		.filter(Boolean)
		.map((segment) => escapeRegex(segment));
	if (segments.length === 0) {
		return normalized;
	}

	let pattern = segments.join(separatorPattern);
	if (hasTrailingSeparator) {
		pattern += separatorPattern;
	}
	return pattern;
}

function findLastDelimiter(text: string): number {
	let lastDelimiter = -1;
	let index = 0;
	for (const character of text) {
		index += character.length;
		if (PATH_DELIMITERS.has(character) || autocompleteSeparatorRegex.test(character)) {
			lastDelimiter = index - 1;
		}
	}
	return lastDelimiter;
}

// Strip opening wrappers before a path, e.g. "(~/Dev" -> "~/Dev" or "`src/ma" -> "src/ma".
// Keep a wrapper if the token also contains its closer, e.g. "app/[slug]/pa" or "(group)/pa".
function stripLeadingWrappers(token: string): string {
	let result = token;
	while (result.length > 0) {
		const closer = PATH_WRAPPERS[result[0]!];
		if (!closer || result.includes(closer, 1)) {
			break;
		}
		result = result.slice(1);
	}
	return result;
}

function findUnclosedQuoteStart(text: string): number | null {
	let inQuotes = false;
	let quoteStart = -1;

	for (let i = 0; i < text.length; i += 1) {
		if (text[i] === '"') {
			inQuotes = !inQuotes;
			if (inQuotes) {
				quoteStart = i;
			}
		}
	}

	return inQuotes ? quoteStart : null;
}

function isTokenStart(text: string, index: number): boolean {
	let start = index;
	while (start > 0 && PATH_WRAPPERS[text[start - 1]!]) {
		start -= 1;
	}
	return PATH_DELIMITERS.has(text[start - 1] ?? "") || tokenStartRegex.test(text.slice(0, start));
}

function extractQuotedPrefix(text: string): string | null {
	const quoteStart = findUnclosedQuoteStart(text);
	if (quoteStart === null) {
		return null;
	}

	if (quoteStart > 0 && text[quoteStart - 1] === "@") {
		if (!isTokenStart(text, quoteStart - 1)) {
			return null;
		}
		return text.slice(quoteStart - 1);
	}

	if (!isTokenStart(text, quoteStart)) {
		return null;
	}

	return text.slice(quoteStart);
}

function parsePathPrefix(prefix: string): { rawPrefix: string; isAtPrefix: boolean; isQuotedPrefix: boolean } {
	if (prefix.startsWith('@"')) {
		return { rawPrefix: prefix.slice(2), isAtPrefix: true, isQuotedPrefix: true };
	}
	if (prefix.startsWith('"')) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: false, isQuotedPrefix: true };
	}
	if (prefix.startsWith("@")) {
		return { rawPrefix: prefix.slice(1), isAtPrefix: true, isQuotedPrefix: false };
	}
	return { rawPrefix: prefix, isAtPrefix: false, isQuotedPrefix: false };
}

function buildCompletionValue(
	path: string,
	options: { isDirectory: boolean; isAtPrefix: boolean; isQuotedPrefix: boolean },
): string {
	const needsQuotes = options.isQuotedPrefix || autocompleteSeparatorRegex.test(path);
	const prefix = options.isAtPrefix ? "@" : "";

	if (!needsQuotes) {
		return `${prefix}${path}`;
	}

	const openQuote = `${prefix}"`;
	const closeQuote = '"';
	return `${openQuote}${path}${closeQuote}`;
}

const MAX_WALK_RESULTS = 100;
// A query with few matches never reaches MAX_WALK_RESULTS, so it reads the whole tree. After this time the matches
// found so far are offered while the walk goes on.
const PARTIAL_RESULTS_AFTER_MS = 800;
// fd starts one thread per core; they contend in the kernel and double the CPU cost of a large tree.
const RECURSIVE_WALK_THREADS = 3;
// fd does not walk in depth order, so an early list can miss a shallow file. This depth is read first.
const SHALLOW_WALK_DEPTH = 4;
const WALK_REUSE_MS = 10_000;
// Characters that mean the same to fd's regex engine and to JavaScript's.
const REUSABLE_QUERY = /^[\p{L}\p{N}_. -]*$/u;

interface WalkEntry {
	path: string;
	isDirectory: boolean;
}

interface WalkResult {
	entries: WalkEntry[];
	/** Every match is listed: the walk was not aborted or cut by its result limit. */
	complete: boolean;
}

/** The entries fd would list for `query`, out of a complete walk for a prefix of it (file name match, smart case). */
function narrowWalkEntries(entries: WalkEntry[], query: string): WalkEntry[] {
	const pattern = new RegExp(query, /\p{Lu}/u.test(query) ? "u" : "iu");
	return entries.filter((entry) => pattern.test(basename(entry.path)));
}

// Use fd to walk directory tree (fast, respects .gitignore)
async function walkDirectoryWithFd(
	baseDir: string,
	fdPath: string,
	query: string,
	signal: AbortSignal,
	options: { maxDepth?: number; threads?: number; onEntries?: (entries: WalkEntry[]) => void },
): Promise<WalkResult> {
	const args = [
		"--base-directory",
		baseDir,
		"--max-results",
		String(MAX_WALK_RESULTS),
		"--type",
		"f",
		"--type",
		"d",
		"--follow",
		"--hidden",
		"--exclude",
		".git",
		"--exclude",
		".git/*",
		"--exclude",
		".git/**",
	];

	if (options.maxDepth !== undefined) {
		args.push("--max-depth", String(options.maxDepth));
	}

	if (options.threads !== undefined) {
		args.push("--threads", String(options.threads));
	}

	if (toDisplayPath(query).includes("/")) {
		args.push("--full-path");
	}

	if (query) {
		args.push(buildFdPathQuery(query));
	}

	return await new Promise((resolve) => {
		if (signal.aborted) {
			resolve({ entries: [], complete: false });
			return;
		}

		const child = spawn(fdPath, args, {
			stdio: ["ignore", "pipe", "pipe"],
		});
		const results: WalkEntry[] = [];
		let lineCount = 0;
		let partialLine = "";
		let resolved = false;

		const finish = (entries: WalkEntry[], complete: boolean) => {
			if (resolved) return;
			resolved = true;
			signal.removeEventListener("abort", killChild);
			resolve({ entries, complete });
		};

		const killChild = () => {
			// A child that never started has no pid; on Node < 24.22 / 26.10 its kill() signals our own process group.
			if (child.pid !== undefined && child.exitCode === null) {
				child.kill("SIGKILL");
			}
		};

		signal.addEventListener("abort", killChild, { once: true });
		child.stdout.setEncoding("utf-8");
		child.stdout.on("data", (chunk: string) => {
			const lines = (partialLine + chunk).split("\n");
			partialLine = lines.pop() ?? "";
			const entries: WalkEntry[] = [];

			for (const line of lines) {
				if (!line) continue;
				lineCount += 1;
				const displayLine = toDisplayPath(line);
				const hasTrailingSeparator = displayLine.endsWith("/");
				const normalizedPath = hasTrailingSeparator ? displayLine.slice(0, -1) : displayLine;
				if (normalizedPath === ".git" || normalizedPath.startsWith(".git/") || normalizedPath.includes("/.git/")) {
					continue;
				}

				entries.push({
					path: displayLine,
					isDirectory: hasTrailingSeparator,
				});
			}

			results.push(...entries);
			options.onEntries?.(entries);
		});
		child.on("error", () => {
			finish([], false);
		});
		child.on("close", (code) => {
			if (signal.aborted || code !== 0) {
				finish([], false);
				return;
			}

			finish(results, lineCount < MAX_WALK_RESULTS);
		});
	});
}

export interface AutocompleteItem {
	value: string;
	label: string;
	description?: string;
	/**
	 * The command requires arguments: confirming the row completes `/name ` and waits for
	 * arguments instead of submitting.
	 */
	awaitsArguments?: boolean;
}

type Awaitable<T> = T | Promise<T>;

export interface SlashCommand {
	name: string;
	description?: string;
	argumentHint?: string;
	/** Whether picker Enter must wait for arguments. Omitted means: wait only when `argumentHint` is set. */
	requiresArguments?: boolean;
	// Function to get argument completions for this command
	// Returns null if no argument completion is available
	getArgumentCompletions?(argumentPrefix: string): Awaitable<AutocompleteItem[] | null>;
}

export interface AutocompleteSuggestions {
	items: AutocompleteItem[];
	prefix: string; // What we're matching against (e.g., "/" or "src/")
}

/** Line-local character range, `end` exclusive. */
export interface MentionRange {
	readonly start: number;
	readonly end: number;
}

export interface AutocompleteProvider {
	/** Characters that should naturally trigger this provider at token boundaries. */
	triggerCharacters?: string[];

	// Get autocomplete suggestions for current text/cursor position
	// Returns null if no suggestions available
	// A slow search may call `onPartial` with what it found so far; the returned suggestions replace it
	getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		options: { signal: AbortSignal; force?: boolean; onPartial?: (suggestions: AutocompleteSuggestions) => void },
	): Promise<AutocompleteSuggestions | null>;

	// Apply the selected item
	// Returns the new text and cursor position
	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): {
		lines: string[];
		cursorLine: number;
		cursorCol: number;
	};

	// Check if file completion should trigger for explicit Tab completion
	shouldTriggerFileCompletion?(lines: string[], cursorLine: number, cursorCol: number): boolean;

	/**
	 * Ranges on one logical line that resolve to a known mention (for example
	 * a `$skill` token). The editor styles them through `EditorTheme.mention`.
	 */
	getMentionRanges?(line: string): readonly MentionRange[];
}

// Combined provider that handles both slash commands and file paths
export class CombinedAutocompleteProvider implements AutocompleteProvider {
	private commands: (SlashCommand | AutocompleteItem)[];
	private basePath: string;
	private fdPath: string | null;
	private lastCompleteWalk: { baseDir: string; query: string; entries: WalkEntry[]; at: number } | undefined;
	private skillNames:
		| { commands: readonly (SlashCommand | AutocompleteItem)[]; names: ReadonlySet<string> }
		| undefined;

	constructor(commands: (SlashCommand | AutocompleteItem)[] = [], basePath: string, fdPath: string | null = null) {
		// Own the list: a caller mutating its array afterwards must not leave the skill-name set stale.
		this.commands = [...commands];
		this.basePath = basePath;
		this.fdPath = fdPath;
	}

	getMentionRanges(line: string): readonly MentionRange[] {
		return findDollarSkillMentions(line, this.skillNameSet()).map(({ start, end }) => ({ start, end }));
	}

	/** Skill names of the command list, rebuilt whenever that list is replaced; the editor asks on every render. */
	private skillNameSet(): ReadonlySet<string> {
		const cached = this.skillNames;
		if (cached?.commands === this.commands) return cached.names;
		const names = knownSkillNames(this.commands);
		this.skillNames = { commands: this.commands, names };
		return names;
	}

	async getSuggestions(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		options: { signal: AbortSignal; force?: boolean; onPartial?: (suggestions: AutocompleteSuggestions) => void },
	): Promise<AutocompleteSuggestions | null> {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		const atPrefix = this.extractAtPrefix(textBeforeCursor);
		if (atPrefix) {
			const { rawPrefix, isQuotedPrefix } = parsePathPrefix(atPrefix);
			const { onPartial } = options;
			const suggestions = await this.getFuzzyFileSuggestions(rawPrefix, {
				isQuotedPrefix,
				signal: options.signal,
				onPartial: onPartial && ((items) => onPartial({ items, prefix: atPrefix })),
			});
			if (suggestions.length === 0) return null;

			return {
				items: suggestions,
				prefix: atPrefix,
			};
		}

		const dollarContext = getDollarInvocationContext(textBeforeCursor, cursorLine, this.commands);
		if (dollarContext) {
			const suggestions = getDollarInvocationSuggestions(
				this.commands,
				dollarContext.query,
				dollarContext.skillsOnly,
			);
			if (suggestions.length === 0) return null;
			return {
				items: suggestions,
				prefix: dollarContext.prefix,
			};
		}

		const commandText = textBeforeCursor.trimStart();
		if (!options.force && commandText.startsWith("/")) {
			const spaceIndex = commandText.indexOf(" ");

			if (spaceIndex === -1) {
				const prefix = commandText.slice(1);
				const filtered = getSlashCommandSuggestions(this.commands, prefix);

				if (filtered.length === 0) return null;

				return {
					items: filtered,
					prefix: commandText,
				};
			}

			const tokenStart = textBeforeCursor.search(/\S+$/);
			const currentToken = tokenStart === -1 ? "" : textBeforeCursor.slice(tokenStart);
			if (
				currentToken.startsWith("/skill:") &&
				this.isLeadingKnownSkillCommandRun(textBeforeCursor.slice(0, tokenStart))
			) {
				const skillCommands = this.commands.filter((command) => {
					const name = "name" in command ? command.name : command.value;
					return name.startsWith("skill:");
				});
				const filtered = getSlashCommandSuggestions(skillCommands, currentToken.slice(1));

				if (filtered.length === 0) return null;

				return {
					items: filtered,
					prefix: currentToken,
				};
			}

			const commandName = commandText.slice(1, spaceIndex);
			const argumentText = commandText.slice(spaceIndex + 1);

			const command = this.commands.find((cmd) => {
				const name = "name" in cmd ? cmd.name : cmd.value;
				return name === commandName;
			});
			if (!command || !("getArgumentCompletions" in command) || !command.getArgumentCompletions) {
				return null;
			}

			const argumentSuggestions = await command.getArgumentCompletions(argumentText);
			if (!Array.isArray(argumentSuggestions) || argumentSuggestions.length === 0) {
				return null;
			}

			return {
				items: argumentSuggestions,
				prefix: argumentText,
			};
		}

		const pathMatch = this.extractPathPrefix(textBeforeCursor, options.force ?? false);
		if (pathMatch === null) {
			return null;
		}

		const suggestions = this.getFileSuggestions(pathMatch);
		if (suggestions.length === 0) return null;

		return {
			items: suggestions,
			prefix: pathMatch,
		};
	}

	applyCompletion(
		lines: string[],
		cursorLine: number,
		cursorCol: number,
		item: AutocompleteItem,
		prefix: string,
	): { lines: string[]; cursorLine: number; cursorCol: number } {
		const currentLine = lines[cursorLine] || "";
		const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
		const afterCursor = currentLine.slice(cursorCol);
		const isQuotedPrefix = prefix.startsWith('"') || prefix.startsWith('@"');
		const hasLeadingQuoteAfterCursor = afterCursor.startsWith('"');
		const hasTrailingQuoteInItem = item.value.endsWith('"');
		const adjustedAfterCursor =
			isQuotedPrefix && hasTrailingQuoteInItem && hasLeadingQuoteAfterCursor ? afterCursor.slice(1) : afterCursor;

		if (prefix.startsWith("$") && (item.value.startsWith("/") || item.value.startsWith("$"))) {
			const newLine = `${beforePrefix}${item.value} ${adjustedAfterCursor}`;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;
			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + item.value.length + 1,
			};
		}

		// Check if we're completing a slash command (prefix starts with "/" but NOT a file path).
		// Skill commands may also appear after an already-known leading skill command.
		const isSlashCommand =
			prefix.startsWith("/") &&
			!prefix.slice(1).includes("/") &&
			(beforePrefix.trim() === "" ||
				(prefix.startsWith("/skill:") && this.isLeadingKnownSkillCommandRun(beforePrefix)));
		if (isSlashCommand) {
			// This is a command name completion. A namespace (`skill:`) gets no trailing space so the
			// editor can list that namespace's commands right after it.
			const separator = isSlashNamespaceItem(item.value) ? "" : " ";
			const newLine = `${beforePrefix}/${item.value}${separator}${adjustedAfterCursor}`;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;

			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + 1 + item.value.length + separator.length,
			};
		}

		// Check if we're completing a file attachment (prefix starts with "@")
		if (prefix.startsWith("@")) {
			// This is a file attachment completion
			// Don't add space after directories so user can continue autocompleting
			const isDirectory = item.label.endsWith("/");
			const suffix = isDirectory ? "" : " ";
			const newLine = `${beforePrefix + item.value}${suffix}${adjustedAfterCursor}`;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;

			const hasTrailingQuote = item.value.endsWith('"');
			const cursorOffset = isDirectory && hasTrailingQuote ? item.value.length - 1 : item.value.length;

			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + cursorOffset + suffix.length,
			};
		}

		// Check if we're in a slash command context (beforePrefix contains "/command ")
		const textBeforeCursor = currentLine.slice(0, cursorCol);
		if (textBeforeCursor.includes("/") && textBeforeCursor.includes(" ")) {
			// This is likely a command argument completion
			const newLine = beforePrefix + item.value + adjustedAfterCursor;
			const newLines = [...lines];
			newLines[cursorLine] = newLine;

			const isDirectory = item.label.endsWith("/");
			const hasTrailingQuote = item.value.endsWith('"');
			const cursorOffset = isDirectory && hasTrailingQuote ? item.value.length - 1 : item.value.length;

			return {
				lines: newLines,
				cursorLine,
				cursorCol: beforePrefix.length + cursorOffset,
			};
		}

		// For file paths, complete the path
		const newLine = beforePrefix + item.value + adjustedAfterCursor;
		const newLines = [...lines];
		newLines[cursorLine] = newLine;

		const isDirectory = item.label.endsWith("/");
		const hasTrailingQuote = item.value.endsWith('"');
		const cursorOffset = isDirectory && hasTrailingQuote ? item.value.length - 1 : item.value.length;

		return {
			lines: newLines,
			cursorLine,
			cursorCol: beforePrefix.length + cursorOffset,
		};
	}

	private isLeadingKnownSkillCommandRun(text: string): boolean {
		const tokens = text.trim().split(/\s+/);
		return (
			tokens.length > 0 &&
			tokens.every((token) => {
				if (!token.startsWith("/skill:")) return false;
				const commandName = token.slice(1);
				return this.commands.some((command) => {
					const name = "name" in command ? command.name : command.value;
					return name === commandName;
				});
			})
		);
	}

	// Extract @ prefix for fuzzy file suggestions
	private extractAtPrefix(text: string): string | null {
		const quotedPrefix = extractQuotedPrefix(text);
		if (quotedPrefix?.startsWith('@"')) {
			return quotedPrefix;
		}

		const lastDelimiterIndex = findLastDelimiter(text);
		const token = stripLeadingWrappers(lastDelimiterIndex === -1 ? text : text.slice(lastDelimiterIndex + 1));

		if (token.startsWith("@")) {
			return token;
		}

		return null;
	}

	// Extract a path-like prefix from the text before cursor
	private extractPathPrefix(text: string, forceExtract: boolean = false): string | null {
		const quotedPrefix = extractQuotedPrefix(text);
		if (quotedPrefix) {
			return quotedPrefix;
		}

		const lastDelimiterIndex = findLastDelimiter(text);
		const pathPrefix = stripLeadingWrappers(lastDelimiterIndex === -1 ? text : text.slice(lastDelimiterIndex + 1));

		// For forced extraction (Tab key), always return something
		if (forceExtract) {
			return pathPrefix;
		}

		// For natural triggers, return if it looks like a path, ends with /, starts with ~/, .
		// Only return empty string if the text looks like it's starting a path context
		if (pathPrefix.includes("/") || pathPrefix.startsWith(".") || pathPrefix.startsWith("~/")) {
			return pathPrefix;
		}

		// Return an empty prefix after whitespace or CJK punctuation, but not for empty text.
		// Empty text should not trigger file suggestions - that's for forced Tab completion
		if (pathPrefix === "" && text !== "" && tokenStartRegex.test(text)) {
			return pathPrefix;
		}

		return null;
	}

	// Expand home directory (~/) to actual home path
	private expandHomePath(path: string): string {
		if (path.startsWith("~/")) {
			const expandedPath = join(homedir(), path.slice(2));
			// Preserve trailing slash if original path had one
			return path.endsWith("/") && !expandedPath.endsWith("/") ? `${expandedPath}/` : expandedPath;
		} else if (path === "~") {
			return homedir();
		}
		return path;
	}

	private resolveScopedFuzzyQuery(rawQuery: string): { baseDir: string; query: string; displayBase: string } | null {
		const normalizedQuery = toDisplayPath(rawQuery);
		const slashIndex = normalizedQuery.lastIndexOf("/");
		if (slashIndex === -1) {
			return null;
		}

		const displayBase = normalizedQuery.slice(0, slashIndex + 1);
		const query = normalizedQuery.slice(slashIndex + 1);

		let baseDir: string;
		if (displayBase.startsWith("~/")) {
			baseDir = this.expandHomePath(displayBase);
		} else if (displayBase.startsWith("/")) {
			baseDir = displayBase;
		} else {
			baseDir = join(this.basePath, displayBase);
		}

		try {
			if (!statSync(baseDir).isDirectory()) {
				return null;
			}
		} catch {
			return null;
		}

		return { baseDir, query, displayBase };
	}

	private scopedPathForDisplay(displayBase: string, relativePath: string): string {
		const normalizedRelativePath = toDisplayPath(relativePath);
		if (displayBase === "/") {
			return `/${normalizedRelativePath}`;
		}
		return `${toDisplayPath(displayBase)}${normalizedRelativePath}`;
	}

	// Get file/directory suggestions for a given path prefix
	private getFileSuggestions(prefix: string): AutocompleteItem[] {
		try {
			let searchDir: string;
			let searchPrefix: string;
			const { rawPrefix, isAtPrefix, isQuotedPrefix } = parsePathPrefix(prefix);
			let expandedPrefix = rawPrefix;

			// Handle home directory expansion
			if (expandedPrefix.startsWith("~")) {
				expandedPrefix = this.expandHomePath(expandedPrefix);
			}

			const isRootPrefix =
				rawPrefix === "" ||
				rawPrefix === "./" ||
				rawPrefix === "../" ||
				rawPrefix === "~" ||
				rawPrefix === "~/" ||
				rawPrefix === "/" ||
				(isAtPrefix && rawPrefix === "");

			if (isRootPrefix) {
				// Complete from specified position
				if (rawPrefix.startsWith("~") || expandedPrefix.startsWith("/")) {
					searchDir = expandedPrefix;
				} else {
					searchDir = join(this.basePath, expandedPrefix);
				}
				searchPrefix = "";
			} else if (rawPrefix.endsWith("/")) {
				// If prefix ends with /, show contents of that directory
				if (rawPrefix.startsWith("~") || expandedPrefix.startsWith("/")) {
					searchDir = expandedPrefix;
				} else {
					searchDir = join(this.basePath, expandedPrefix);
				}
				searchPrefix = "";
			} else {
				// Split into directory and file prefix
				const dir = dirname(expandedPrefix);
				const file = basename(expandedPrefix);
				if (rawPrefix.startsWith("~") || expandedPrefix.startsWith("/")) {
					searchDir = dir;
				} else {
					searchDir = join(this.basePath, dir);
				}
				searchPrefix = file;
			}

			const entries = readdirSync(searchDir, { withFileTypes: true });
			const suggestions: AutocompleteItem[] = [];

			for (const entry of entries) {
				if (!entry.name.toLowerCase().startsWith(searchPrefix.toLowerCase())) {
					continue;
				}

				// Check if entry is a directory (or a symlink pointing to a directory)
				let isDirectory = entry.isDirectory();
				if (!isDirectory && entry.isSymbolicLink()) {
					try {
						const fullPath = join(searchDir, entry.name);
						isDirectory = statSync(fullPath).isDirectory();
					} catch {
						// Broken symlink or permission error - treat as file
					}
				}

				let relativePath: string;
				const name = entry.name;
				const displayPrefix = rawPrefix;

				if (displayPrefix.endsWith("/")) {
					// If prefix ends with /, append entry to the prefix
					relativePath = displayPrefix + name;
				} else if (displayPrefix.includes("/") || displayPrefix.includes("\\")) {
					// Preserve ~/ format for home directory paths
					if (displayPrefix.startsWith("~/")) {
						const homeRelativeDir = displayPrefix.slice(2); // Remove ~/
						const dir = dirname(homeRelativeDir);
						relativePath = `~/${dir === "." ? name : join(dir, name)}`;
					} else if (displayPrefix.startsWith("/")) {
						// Absolute path - construct properly
						const dir = dirname(displayPrefix);
						if (dir === "/") {
							relativePath = `/${name}`;
						} else {
							relativePath = `${dir}/${name}`;
						}
					} else {
						relativePath = join(dirname(displayPrefix), name);
						// path.join normalizes away ./ prefix, preserve it
						if (displayPrefix.startsWith("./") && !relativePath.startsWith("./")) {
							relativePath = `./${relativePath}`;
						}
					}
				} else {
					// For standalone entries, preserve ~/ if original prefix was ~/
					if (displayPrefix.startsWith("~")) {
						relativePath = `~/${name}`;
					} else {
						relativePath = name;
					}
				}

				relativePath = toDisplayPath(relativePath);
				const pathValue = isDirectory ? `${relativePath}/` : relativePath;
				const value = buildCompletionValue(pathValue, {
					isDirectory,
					isAtPrefix,
					isQuotedPrefix,
				});

				suggestions.push({
					value,
					label: name + (isDirectory ? "/" : ""),
				});
			}

			// Sort directories first, then alphabetically
			suggestions.sort((a, b) => {
				const aIsDir = a.label.endsWith("/");
				const bIsDir = b.label.endsWith("/");
				if (aIsDir && !bIsDir) return -1;
				if (!aIsDir && bIsDir) return 1;
				return a.label.localeCompare(b.label);
			});

			return suggestions;
		} catch (_e) {
			// Directory doesn't exist or not accessible
			return [];
		}
	}

	// Score an entry against the query (higher = better match)
	// isDirectory adds bonus to prioritize folders
	private scoreEntry(filePath: string, query: string, isDirectory: boolean): number {
		const fileName = basename(filePath);
		const lowerFileName = fileName.toLowerCase();
		const lowerQuery = query.toLowerCase();

		let score = 0;

		// Exact filename match (highest)
		if (lowerFileName === lowerQuery) score = 100;
		// Filename starts with query
		else if (lowerFileName.startsWith(lowerQuery)) score = 80;
		// Substring match in filename
		else if (lowerFileName.includes(lowerQuery)) score = 50;
		// Substring match in full path
		else if (filePath.toLowerCase().includes(lowerQuery)) score = 30;

		// Directories get a bonus to appear first
		if (isDirectory && score > 0) score += 10;

		return score;
	}

	/**
	 * Matches at any depth, shallow ones first. When the walks take long, `onPartial` gets what they found so far, and
	 * again with each further find until it returns true: it had something to show.
	 * Typing on after a complete walk narrows its entries instead of walking again.
	 */
	private async getRecursiveEntries(
		fdPath: string,
		baseDir: string,
		query: string,
		signal: AbortSignal,
		onPartial?: (entries: WalkEntry[]) => boolean,
	): Promise<WalkEntry[]> {
		const reusable = REUSABLE_QUERY.test(query);
		const last = this.lastCompleteWalk;
		if (
			reusable &&
			last?.baseDir === baseDir &&
			query.startsWith(last.query) &&
			performance.now() - last.at < WALK_REUSE_MS
		) {
			return narrowWalkEntries(last.entries, query);
		}

		const at = performance.now();
		const found: WalkEntry[] = [];
		let offered: WalkEntry[] | undefined;
		let due = false;
		const offer = () => {
			if (!onPartial || !due || offered || signal.aborted) return;
			const entries = [...found];
			if (onPartial(entries)) offered = entries;
		};
		const timer = setTimeout(() => {
			due = true;
			offer();
		}, PARTIAL_RESULTS_AFTER_MS);
		const options = {
			threads: RECURSIVE_WALK_THREADS,
			onEntries: (entries: WalkEntry[]) => {
				found.push(...entries);
				offer();
			},
		};

		try {
			const shallow = await walkDirectoryWithFd(baseDir, fdPath, query, signal, {
				...options,
				maxDepth: SHALLOW_WALK_DEPTH,
			});
			const deep = await walkDirectoryWithFd(baseDir, fdPath, query, signal, options);
			if (reusable && deep.complete) {
				this.lastCompleteWalk = { baseDir, query, entries: deep.entries, at };
			}
			// A walk that fails lists nothing; what was already offered stays.
			return [...shallow.entries, ...deep.entries, ...(offered ?? [])];
		} finally {
			clearTimeout(timer);
		}
	}

	// Fuzzy file search using fd (fast, respects .gitignore)
	private async getFuzzyFileSuggestions(
		query: string,
		options: { isQuotedPrefix: boolean; signal: AbortSignal; onPartial?: (items: AutocompleteItem[]) => void },
	): Promise<AutocompleteItem[]> {
		if (!this.fdPath || options.signal.aborted) {
			return [];
		}

		try {
			const scopedQuery = this.resolveScopedFuzzyQuery(query);
			const fdBaseDir = scopedQuery?.baseDir ?? this.basePath;
			const fdQuery = scopedQuery?.query ?? query;
			const { entries: baseDirEntries } = await walkDirectoryWithFd(
				fdBaseDir,
				this.fdPath,
				fdQuery,
				options.signal,
				{ maxDepth: 1 },
			);
			const suggest = (recursiveEntries: WalkEntry[]) =>
				this.rankFileSuggestions(
					[...baseDirEntries, ...recursiveEntries],
					fdQuery,
					scopedQuery?.displayBase,
					options.isQuotedPrefix,
				);
			const { onPartial } = options;
			const recursiveEntries = await this.getRecursiveEntries(
				this.fdPath,
				fdBaseDir,
				fdQuery,
				options.signal,
				onPartial &&
					((entries) => {
						const items = suggest(entries);
						if (items.length > 0) onPartial(items);
						return items.length > 0;
					}),
			);
			return options.signal.aborted ? [] : suggest(recursiveEntries);
		} catch {
			return [];
		}
	}

	/** The best 20 of `entries` for `query`, each path once. */
	private rankFileSuggestions(
		entries: WalkEntry[],
		query: string,
		displayBase: string | undefined,
		isQuotedPrefix: boolean,
	): AutocompleteItem[] {
		const uniqueEntries = [...new Map(entries.map((entry) => [entry.path, entry])).values()];
		const scoredEntries = uniqueEntries
			.map((entry) => ({
				...entry,
				score: query ? this.scoreEntry(entry.path, query, entry.isDirectory) : 1,
			}))
			.filter((entry) => entry.score > 0);

		scoredEntries.sort((a, b) => {
			const scoreDiff = b.score - a.score;
			if (scoreDiff !== 0) return scoreDiff;

			const aDepth = toDisplayPath(a.path).split("/").filter(Boolean).length;
			const bDepth = toDisplayPath(b.path).split("/").filter(Boolean).length;
			const depthDiff = aDepth - bDepth;
			if (depthDiff !== 0) return depthDiff;

			const lengthDiff = a.path.length - b.path.length;
			if (lengthDiff !== 0) return lengthDiff;

			return a.path.localeCompare(b.path);
		});

		return scoredEntries.slice(0, 20).map(({ path: entryPath, isDirectory }) => {
			const pathWithoutSlash = isDirectory ? entryPath.slice(0, -1) : entryPath;
			const displayPath =
				displayBase === undefined ? pathWithoutSlash : this.scopedPathForDisplay(displayBase, pathWithoutSlash);
			const completionPath = isDirectory ? `${displayPath}/` : displayPath;
			return {
				value: buildCompletionValue(completionPath, { isDirectory, isAtPrefix: true, isQuotedPrefix }),
				label: basename(pathWithoutSlash) + (isDirectory ? "/" : ""),
				description: displayPath,
			};
		});
	}

	// Check if we should trigger file completion (called on Tab key)
	shouldTriggerFileCompletion(lines: string[], cursorLine: number, cursorCol: number): boolean {
		const currentLine = lines[cursorLine] || "";
		const textBeforeCursor = currentLine.slice(0, cursorCol);

		// Don't trigger if we're typing a slash command at the start of the line
		if (textBeforeCursor.trim().startsWith("/") && !textBeforeCursor.trim().includes(" ")) {
			return false;
		}

		return true;
	}
}
