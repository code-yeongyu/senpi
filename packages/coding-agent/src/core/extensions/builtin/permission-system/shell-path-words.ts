import * as os from "node:os";
import * as path from "node:path";
import { BRACES, type BashReadWord, type BashWordPart, plainBraces, readBashWords } from "./bash-command-segments.ts";
import { networkRoot } from "../../../../utils/network-root.ts";
import { currentPathFacts } from "./path-facts.ts";

/** Characters of spellings looked at for one command; past it the answer is that any path can be named. */
const MAX_WORK = 600_000;
/** What looking at one spelling costs besides its length. */
const WORK_PER_LOOK = 20;
/** Paths one command may name before the same answer. */
const MAX_PATHS = 2000;
/** No system opens a longer path. */
const MAX_PATH_LENGTH = 32_768;
/** Values kept for one variable the command itself sets. */
const MAX_VALUES = 8;
/** Programs that take a separator as in `cut -d/`, `awk -F/` and `sort -t/`. */
const SEPARATOR_PROGRAMS = new Set(["awk", "column", "cut", "gawk", "join", "mawk", "paste", "sort"]);
/** Names a shell sets itself, so this process's environment does not know their value. */
const SHELL_SET =
	/^(?:[?$#!@*-]|[0-9]+|BASH.*|COLUMNS|DIRSTACK|EPOCH.*|EUID|FUNCNAME|GROUPS|HIST.*|HOSTNAME|HOSTTYPE|IFS|LINENO|LINES|MACHTYPE|OPT.*|OSTYPE|PIPESTATUS|PPID|PS[0-4]|RANDOM|REPLY|SECONDS|SHELLOPTS|SHLVL|SRANDOM|UID|ZSH.*)$/;
/** Devices that hold no file of the user's; `/dev/fd/N` is a file the command has already opened by name. */
const OWN_STREAM = /^\/dev\/(?:null|zero|tty|std(?:in|out|err)|fd\/[0-9]+)$/;
/** Stands for an expansion that may be empty: `$dir/src` is `/src` only if `$dir` is. */
const UNKNOWN = "\uE000";
/** Stands for the blank an unset `IFS` holds. */
const BLANK = "\uE001";
const PRINT_DIRECTORY = /^(?:\$\(\s*pwd(?:\s+-[LP])?\s*\)|`\s*pwd(?:\s+-[LP])?\s*`)$/;

/** What splits a word into names, and what makes a word a path that can lead out of a folder. */
const POSIX = {
	path: path.posix,
	fromRoot: /^\//,
	separators: /[=:,@<]/g,
	leadsOut: /^(?:[/~]|\$HOME)|(?:^|\/)\.\.(?:\/|$)/,
};
const WINDOWS = {
	path: path.win32,
	fromRoot: /^[\\/]/,
	// The `:` of a drive (`C:\`, `X=C:/`, `-IC:/`) belongs to its path.
	separators: /[=,@<]|(?<!(?:^(?:-[A-Za-z0-9])?|[=:,@<])[A-Za-z](?=:[\\/])):/g,
	leadsOut: /^(?:[\\/~]|\$HOME|[A-Za-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)/,
};

/** The command names more than can be looked at. */
class TooMuch extends Error {}

/** The paths of one shell command, collected within a fixed amount of work. */
class PathReader {
	readonly paths = new Set<string>();
	private work = 0;
	private readonly cwd: string;
	private readonly platform: NodeJS.Platform;
	private readonly system: typeof POSIX;
	/** The names the command gives a value to, each with the plain values it gives. */
	private readonly assigned = new Map<string, string[]>();

	constructor(words: readonly BashReadWord[], cwd: string, platform: NodeJS.Platform) {
		this.cwd = cwd;
		this.platform = platform;
		this.system = platform === "win32" ? WINDOWS : POSIX;
		for (const { parts } of words) {
			const [, name, value] = /^([A-Za-z_][A-Za-z0-9_]*)(?:\[|\+?=(.*)|$)/s.exec(textOf(parts[0])) ?? [];
			if (name === undefined) continue;
			const values = this.assigned.get(name) ?? [];
			if (parts.length === 1 && value && values.length < MAX_VALUES) values.push(plainBraces(value));
			this.assigned.set(name, values);
		}
	}

	private spend(amount: number): void {
		this.work += amount + WORK_PER_LOOK;
		if (this.work > MAX_WORK || this.paths.size > MAX_PATHS) throw new TooMuch();
	}

	read(word: BashReadWord): void {
		const changesDirectory = word.program === "cd" || word.program === "chdir" || word.program === "pushd";
		for (const spelled of this.spellings(word.parts)) {
			for (const item of this.expandBraces(spelled)) {
				if (item === "" && changesDirectory) this.paths.add("~");
				// `IFS` starts out as blanks, so `a${IFS}b` is two words.
				for (const text of item.split(BLANK)) this.readText(text, word);
			}
		}
	}

	/** What the word reads as once expanded: with each value a variable is known to take, as a name, and as nothing. */
	private spellings(parts: readonly BashWordPart[]): Set<string> {
		const known = parts.map((part) => (typeof part === "string" ? [part] : this.valuesOf(part)));
		const open = known.some((values) => values.includes(UNKNOWN));
		const count = Math.max(...known.map((values) => values.length), 0);
		const texts = new Set<string>();
		const add = (pick: (values: readonly string[], part: BashWordPart) => string) => {
			const text = known.map((values, index) => pick(values, parts[index] ?? "")).join("");
			this.spend(text.length);
			// Only `$HOME/…` keeps its spelling: `$HOME.old` is another folder.
			texts.add(text.replace(/\$HOME(?![/\\]|$)/g, () => os.homedir()));
		};
		for (let at = 0; at < count; at += 1) add((values) => values[Math.min(at, values.length - 1)] ?? "");
		if (open)
			add((values, part) => (values.includes(UNKNOWN) ? textOf(part).replace(/[/\\]/g, "_") : (values[0] ?? "")));
		return texts;
	}

	/** The values an expansion can take; `UNKNOWN` among them when only the shell will know. */
	private valuesOf(part: Exclude<BashWordPart, string>): readonly string[] {
		const { name, raw, rest = "" } = part;
		if (PRINT_DIRECTORY.test(raw)) return [this.cwd];
		if (name === undefined) return [UNKNOWN];
		if (name === "IFS" && rest === "" && !this.assigned.has(name)) return [BLANK];
		const own = ownValue(name, this.cwd, this.platform);
		const assigned = this.assigned.get(name);
		const values = assigned === undefined ? [own ?? UNKNOWN] : [...assigned, own || UNKNOWN, UNKNOWN];
		if (rest === "") return values;
		const fallback = /^:?[-=+](.*)$/s.exec(rest)?.[1];
		if (fallback !== undefined) return [...values.filter((value) => value !== ""), fallback.replace(/["'\\]/g, "")];
		if (/^:?\?/.test(rest)) return values;
		// Any other operator changes the value in a way this does not follow; `%` cuts a path to a folder above.
		const cut = rest.startsWith("%")
			? values
					.filter((value) => value !== UNKNOWN)
					.map((value) => path.dirname(value === "$HOME" ? os.homedir() : value))
			: [];
		return [...values, ...cut, UNKNOWN];
	}

	/** `a{b,c}` as `ab` and `ac`. */
	private expandBraces(text: string): string[] {
		if (!text.includes(BRACES.open)) return [plainBraces(text)];
		const done: string[] = [];
		const pending = [text];
		for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
			this.spend(next.length);
			const close = next.indexOf(BRACES.close);
			const open = close < 0 ? -1 : next.lastIndexOf(BRACES.open, close);
			if (open < 0) {
				done.push(plainBraces(next));
				continue;
			}
			const [before, after] = [next.slice(0, open), next.slice(close + 1)];
			const items = next.slice(open + 1, close).split(BRACES.comma);
			// `{x}` and `{1..3}` name nothing new.
			if (items.length === 1) pending.push(`${before}{${items[0]}}${after}`);
			else for (const item of items) pending.push(before + item + after);
		}
		return done;
	}

	/** Adds the paths one expanded word can name: itself, and what stands behind an option or a separator in it. */
	private readText(text: string, { program, guess }: BashReadWord): void {
		this.spend(text.length);
		if (guess && /^\/+$/.test(text)) {
			// `ls /` names the root; the `/` in `s/^/> /` or in a sentence does not.
			if (/^[A-Za-z][A-Za-z0-9_+-]*$/.test(program)) this.paths.add("/");
			return;
		}
		if (!text.startsWith("-")) {
			this.add(text, guess);
		} else if (!text.startsWith("--") && !(/^-[dFt]\/$/.test(text) && SEPARATOR_PROGRAMS.has(program))) {
			// `-C../x`, and a cluster as in `-xf../x`.
			for (let at = 2; at < Math.min(text.length, 8); at += 1) {
				const value = text.slice(at).replace(/^@/, "");
				this.add(value, guess || (at > 2 && this.system.fromRoot.test(value)));
				if (this.system === WINDOWS && /^[A-Za-z]:[\\/]/.test(value)) break;
			}
		}
		const separators = [...text.matchAll(this.system.separators)];
		if (separators.length > MAX_PATHS) throw new TooMuch();
		const isAssignment = /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(text);
		for (const [count, { 0: sign, index }] of separators.entries()) {
			const value = text.slice(index + 1, separators[count + 1]?.index);
			this.spend(value.length);
			// The start of a sentence is no list.
			if (count === 0 && sign !== "=") this.add(text.slice(0, index), guess || /\s/.test(text));
			// `https://…` names a host, not a path.
			if (sign === ":" && value.startsWith("//")) continue;
			// `/a` in `x:/a` can belong to another machine or a container; in `X=b:/a`, `--x=/a` and `@/a` it is a path here.
			const isPath = sign === "=" || (sign === ":" && isAssignment) || index === 0 || text[index - 1] === "=";
			this.add(value, guess || (!isPath && this.system.fromRoot.test(value)));
			if (sign === "=" && count < 4) {
				this.spend(text.length);
				this.add(text.slice(index + 1), guess);
			}
		}
	}

	/** Adds `spelled`, with what an unknown expansion inside it can leave behind. A `guess` counts only where it leads somewhere. */
	private add(spelled: string, guess: boolean): void {
		if (spelled === "" || spelled.length > MAX_PATH_LENGTH) return;
		const whole = spelled.replaceAll(UNKNOWN, "");
		if (!(spelled.startsWith(UNKNOWN) && whole.startsWith("/"))) this.addPath(whole, guess);
		// The value can be empty, or hold a blank that starts a new word: `$dir/src` is `/src` only where that is there.
		for (const tail of spelled.split(UNKNOWN).slice(1)) {
			if (/^\/*\.\.(?:\/|$)/.test(tail)) this.addPath(`${this.cwd}/${tail}`, guess);
			else if (/^\/+[^/]/.test(tail)) this.addPath(tail, true);
		}
	}

	private addPath(value: string, guess: boolean): void {
		if (value === "" || OWN_STREAM.test(value)) return;
		// Some shells let `.*` and `..*` match `..`.
		const opened = asOpened(value, this.cwd).replace(/(^|\/)\.\.?[*?[][^/]*(?=\/)/g, "$1..");
		if (this.paths.has(opened)) return;
		// `"\bword\b"` is a pattern far more often than a path from the root of the drive.
		if (guess || (this.system === WINDOWS && /^\\(?!\\)/.test(opened))) {
			if (/^\/+$/.test(opened) || !this.system.leadsOut.test(opened)) return;
			const absolute = this.system.path.resolve(
				this.cwd,
				opened.replace(/^(?:~|\$HOME)(?=[/\\]|$)/, () => os.homedir()),
			);
			const folder = this.system.path.dirname(absolute);
			// A file still to be written has only its folder.
			// A network path is judged by its text: looking it up would open a connection to that host (senpi#6509).
			if (!networkRoot(opened, this.platform) && !exists(absolute)) {
				if (folder === this.system.path.dirname(folder) || !exists(folder)) return;
			}
		}
		this.paths.add(opened);
		this.spend(opened.length);
	}
}

const textOf = (part: BashWordPart | undefined): string => (typeof part === "string" ? part : (part?.raw ?? ""));

/** The value a variable has before the command runs, or `undefined` when it is unknown here. */
function ownValue(name: string, cwd: string, platform: NodeJS.Platform): string | undefined {
	// `$HOME` stays as written: the path resolver, the prompt and stored rules know it.
	if (name === "HOME") return "$HOME";
	if (name === "PWD") return cwd;
	if (SHELL_SET.test(name)) return undefined;
	const value = process.env[name] ?? "";
	// A list such as `PATH` names no one path.
	return value.includes(platform === "win32" ? ";" : ":") ? undefined : value;
}

/** Whether `value` names something on this machine, from the decision's facts. */
function exists(value: string): boolean {
	try {
		currentPathFacts().stat(value);
		return true;
	} catch {
		return false;
	}
}

/** Spellings the shell or its programs read as a path that the path resolver does not know. */
function asOpened(value: string, cwd: string): string {
	if (/^file:/i.test(value)) return decodeUrl(value.replace(/^file:(?:\/\/[^/]*)?/i, ""));
	const tilde = /^~(\+|-|[A-Za-z_][A-Za-z0-9_.-]*)(?=\/|$)/.exec(value);
	if (tilde === null) return value;
	const rest = value.slice(tilde[0].length);
	if (tilde[1] === "+") return cwd + rest;
	if (tilde[1] === "-") return (process.env.OLDPWD ?? path.dirname(cwd)) + rest;
	return path.join(tilde[1] === "root" ? "/root" : path.join(path.dirname(os.homedir()), tilde[1]), rest);
}

function decodeUrl(value: string): string {
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

/** Every path a shell command names, as spelled, wherever in the command it stands. `/` stands for any path. */
export function shellPathWords(command: string, cwd: string, platform: NodeJS.Platform = process.platform): string[] {
	// A shell drops a NUL, a terminal takes a carriage return for Enter, and the signs used here are no text.
	const text = command
		.replaceAll("\0", "")
		.replaceAll("\r", "\n")
		.replace(/[\uE000-\uE004]/g, "_");
	const { words, complete } = readBashWords(text);
	const reader = new PathReader(words, cwd, platform);
	try {
		for (const word of words) reader.read(word);
	} catch (error) {
		if (!(error instanceof TooMuch)) throw error;
		return ["/"];
	}
	return complete ? [...reader.paths] : [...reader.paths, "/"];
}
