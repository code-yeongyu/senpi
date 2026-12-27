/**
 * Splits a shell command into the simple commands it would run, so the `bash` permission decision
 * can judge every one of them, not only the first.
 *
 * The lexer follows bash's word and operator rules closely enough to find each simple command:
 * `;`, `&&`, `||`, `|`, `|&`, `&` and line breaks end one; subshells `( … )`, command substitution
 * `$( … )` and backticks, process substitution `<( … )` / `>( … )`, `${ … }` and `$(( … ))` and the
 * bodies of unquoted here-documents are searched for the commands they run; redirections and their
 * targets are dropped. Every command name is then normalized: leading assignments and reserved
 * words are skipped, a path is reduced to its basename, and a wrapper (`env`, `sudo`, `xargs`,
 * `bash -c`, `find -exec`, …) yields both its own name and the command it runs.
 *
 * Anything the lexer does not understand (an unterminated quote, a `case`, a function definition,
 * a command name built by an expansion, an unknown wrapper option) makes the whole command
 * `unparsed`, and the caller must not let any command-specific rule allow it.
 */

export type BashCommandAnalysis =
	| { readonly kind: "parsed"; readonly segments: readonly (readonly string[])[] }
	| { readonly kind: "unparsed" };

/** One word of a simple command after quote removal. */
export interface BashCommandWord {
	readonly text: string;
	/** Part of the word comes from an expansion or a glob, so its runtime value is unknown. */
	readonly dynamic: boolean;
	/** Part of the word was quoted or escaped. */
	readonly quoted: boolean;
	/** The text before the word's first expansion (all of `text` for a literal word): `-$G` has `-`. */
	readonly literalPrefix: string;
}

/** A wrapper (`sudo`, `env -i`, `bash -c`, `xargs`, ...) around a simple command, with its own words. */
export interface BashCommandWrapper {
	readonly name: string;
	readonly words: readonly BashCommandWord[];
}

/** One simple command a bash call would run, with the words the permission lines are made of. */
export interface BashCommandSegment {
	/** Basename of the command word. */
	readonly name: string;
	/** The command word as written (`/usr/bin/pkill`, `./kill`, `kill`). */
	readonly nameSpelling: string;
	readonly nameIsPath: boolean;
	/** The words after the name; empty for a wrapper's own entry, whose wrapped command is its own segment. */
	readonly words: readonly BashCommandWord[];
	/** Wrappers around this command, outermost first. */
	readonly wrappers: readonly BashCommandWrapper[];
	/** Commands of one pipeline (`a | b`, and every command a wrapper in it runs) share this number. */
	readonly pipeline: number;
}

export type BashCommandWordsAnalysis =
	| { readonly kind: "parsed"; readonly segments: readonly BashCommandSegment[] }
	| { readonly kind: "unparsed" };

interface Word {
	text: string;
	/** Part of the word comes from an expansion or a glob, so its runtime value is unknown. */
	dynamic: boolean;
	/** Part of the word was quoted or escaped, so it is never a reserved word or an operator. */
	quoted: boolean;
	/** Length of the leading text that is plain (no quote, escape or expansion): only it can name an assignment. */
	plainPrefix: number;
	plainEnded: boolean;
	/** An unquoted `{` that brace expansion may turn into several words. */
	brace: boolean;
	/** An unquoted `*`, `?` or `[` that pathname expansion may replace. */
	glob: boolean;
	/** Length of the text before the first expansion; `undefined` while the word has none. */
	dynamicAt?: number;
	/** The word as the shell builds it, with each expansion kept apart. */
	parts: BashWordPart[];
}

/** Plain text of a word, or an expansion as written: `$X` has a name, `${X:-word}` a name and the `rest` `:-word`. */
export type BashWordPart = string | { readonly raw: string; readonly name?: string; readonly rest?: string };

/** What brace expansion reads: an unquoted `{`, `,` or `}` stands in `parts` as one of these. */
export const BRACES = { open: "\uE002", comma: "\uE003", close: "\uE004" } as const;
const BRACE_PART: Readonly<Record<string, string>> = { "{": BRACES.open, ",": BRACES.comma, "}": BRACES.close };

/** `text` with the brace signs as written. */
export const plainBraces = (text: string): string =>
	text.replaceAll(BRACES.open, "{").replaceAll(BRACES.comma, ",").replaceAll(BRACES.close, "}");

/** One word the shell reads anywhere in a command: an argument, a redirection target, a value, a loop item. */
export interface BashReadWord {
	readonly parts: readonly BashWordPart[];
	/** The name of its simple command, empty for the name itself and what stands before it. */
	readonly program: string;
	/** It stands in a text no shell is seen to run, so it may be prose. */
	readonly guess: boolean;
}

interface LexedSegment {
	readonly words: Word[];
	readonly pipeline: number;
}

/** Every word one command reads, for `readBashWords`. */
class WordReader {
	readonly words: BashReadWord[] = [];
	/** The texts read words come from now are a guess. */
	guess = false;
	complete = true;
	/** Per pipeline: whether a shell runs in it, and the texts it may be given to run. */
	private readonly pipelines = new Map<number, { shell: boolean; readonly scripts: string[] }>();

	private at(pipeline: number) {
		let entry = this.pipelines.get(pipeline);
		if (entry === undefined) {
			entry = { shell: false, scripts: [] };
			this.pipelines.set(pipeline, entry);
		}
		return entry;
	}

	add(parts: readonly BashWordPart[], program: string): void {
		this.words.push({ parts, program, guess: this.guess });
	}

	addWord(word: Word, pipeline: number, program: string): void {
		this.add(word.parts, program);
		const text = plainBraces(word.parts.map((part) => (typeof part === "string" ? part : part.raw)).join(""));
		const expands = word.parts.some((part) => typeof part !== "string");
		// A command whose name only the shell will know can be a shell.
		if (runsScripts(text) || (expands && program === "")) this.at(pipeline).shell = true;
		if (word.quoted && /[\s;&|<>()$`'"\\=]/.test(text)) this.script(text, pipeline);
	}

	script(text: string, pipeline: number): void {
		this.at(pipeline).scripts.push(text);
	}

	/** The words of a text that cannot be split into commands, each on its own. */
	addLoose(text: string): void {
		for (const word of text.split(/[\s;&|<>(){}'"`]+/))
			if (word !== "") this.words.push({ parts: [word], program: "", guess: true });
	}

	/** The texts found since the last call. Without a shell in its pipeline, a text is only a guess. */
	takeScripts(): { text: string; guess: boolean }[] {
		const scripts = [...this.pipelines.values()].flatMap(({ shell, scripts }) =>
			scripts.map((text) => ({ text, guess: this.guess || !shell })),
		);
		this.pipelines.clear();
		return scripts;
	}
}

/**
 * Collects the simple commands of one command, in source order, and numbers its pipelines. With a `reader`, the lexer
 * reads on where it would otherwise refuse the command, because the reader needs each word and not which command has it.
 */
class SegmentSink {
	readonly segments: LexedSegment[] = [];
	readonly reader: WordReader | undefined;
	private pipelines = 0;

	constructor(reader?: WordReader) {
		this.reader = reader;
	}

	newPipeline(): number {
		this.pipelines += 1;
		return this.pipelines;
	}

	/** Lets the reader have a word whose commands were already found. */
	readApart(text: string, depth: number): void {
		if (this.reader === undefined) return;
		try {
			new Lexer(text, depth, this).run();
		} catch {
			this.reader.complete = false;
		}
	}
}

class Unparsed extends Error {}

const MAX_DEPTH = 12;
/** Longer commands are not lexed at all: they are `unparsed`, so only a `*` rule can decide them. */
export const MAX_COMMAND_LENGTH = 64 * 1024;
/** Total characters the lexer may visit across every nested scan of one command before giving up. */
const MAX_STEPS = 4_000_000;
/** Words a best-effort candidate needs: the longest `BashArity` prefix is three words. */
const CANDIDATE_WORDS = 3;

// Module state, safe because `analyzeBashCommand` is synchronous and never re-enters itself.
let steps = 0;
/** Counts lexer work; overrunning the budget makes the command `unparsed`, never slow. */
const step = (count = 1) => {
	steps += count;
	if (steps > MAX_STEPS) fail();
};

const fail = (): never => {
	throw new Unparsed();
};

const DESCRIPTOR = /^(?:[0-9]+|\{[A-Za-z_][A-Za-z0-9_]*(?:\[.*\])?\})$/s;
const NAME_CHAR = /[A-Za-z0-9_]/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/;

/** A leading `NAME=value` word, decided on its plain prefix as bash decides it before expansion. */
const isAssignment = (word: Word): boolean => {
	const match = ASSIGNMENT.exec(word.text);
	return match !== null && match[0].length <= word.plainPrefix;
};

/** Index just past the `)` that closes a `(` opened right before `start`, skipping quoted text. */
function matchParen(source: string, start: number): number {
	let depth = 1;
	let index = start;
	while (index < source.length) {
		step();
		const char = source[index];
		if (char === "\\") {
			index += 2;
			continue;
		}
		if (char === "$" && source[index + 1] === "'") {
			index = skipAnsiC(source, index + 2);
			continue;
		}
		if (char === "'") {
			const end = source.indexOf("'", index + 1);
			if (end < 0) fail();
			index = end + 1;
			continue;
		}
		if (char === '"') {
			index = skipDoubleQuoted(source, index + 1);
			continue;
		}
		if (char === "`") {
			index = skipBackticks(source, index + 1);
			continue;
		}
		if (char === "(") depth += 1;
		if (char === ")") {
			depth -= 1;
			if (depth === 0) return index + 1;
		}
		index += 1;
	}
	return fail();
}

/** Index just past the closing `"` of a double-quoted string that starts at `start`. */
function skipDoubleQuoted(source: string, start: number): number {
	let index = start;
	while (index < source.length) {
		step();
		const char = source[index];
		if (char === "\\") {
			index += 2;
			continue;
		}
		if (char === '"') return index + 1;
		if (char === "`") {
			index = skipBackticks(source, index + 1);
			continue;
		}
		if (char === "$" && source[index + 1] === "(") {
			index = matchParen(source, index + 2);
			continue;
		}
		index += 1;
	}
	return fail();
}

/** Index just past the closing backtick of a backtick substitution that starts at `start`. */
function skipBackticks(source: string, start: number): number {
	let index = start;
	while (index < source.length) {
		step();
		const char = source[index];
		if (char === "\\") {
			index += 2;
			continue;
		}
		if (char === "`") return index + 1;
		index += 1;
	}
	return fail();
}

/** Index just past the `'` closing a `$'` string whose body starts at `start`. */
function skipAnsiC(source: string, start: number): number {
	let index = start;
	while (index < source.length && source[index] !== "'") index += source[index] === "\\" ? 2 : 1;
	return index < source.length ? index + 1 : fail();
}

/**
 * Whether the `((` whose first `(` is at `open` is arithmetic: its inner `(` must close right before the
 * outer one. Otherwise bash reads it as a command substitution or subshell that starts with a subshell.
 */
function isArithmetic(source: string, open: number): boolean {
	const outerEnd = matchParen(source, open + 1);
	const innerEnd = matchParen(source, open + 2);
	return innerEnd === outerEnd - 1;
}

/** The unescaped body of a backtick substitution: bash removes `\` before `$`, `` ` `` and `\`, and in double quotes before `"`. */
function unescapeBackticks(body: string, inDoubleQuotes: boolean): string {
	return body.replace(inDoubleQuotes ? /\\([$`"\\])/g : /\\([$`\\])/g, "$1");
}

const ANSI_C: Readonly<Record<string, string>> = {
	a: "\x07",
	b: "\b",
	e: "\x1b",
	E: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
};

/** The text of a `$'…'` string. */
function decodeAnsiC(body: string): string {
	const text = body.replace(
		/\\(?:x\{?([0-9A-Fa-f]{1,2})\}?|u([0-9A-Fa-f]{1,4})|U([0-9A-Fa-f]{1,8})|([0-7]{1,3})|c(.)|(.))/gs,
		(whole, hex, short, long, octal, control, char) => {
			if (octal !== undefined) return String.fromCharCode(Number.parseInt(octal, 8) & 0xff);
			if (control !== undefined) return String.fromCharCode(control.charCodeAt(0) & 0x1f);
			if (char !== undefined) return ANSI_C[char] ?? ("\\'\"?".includes(char) ? char : whole);
			const code = Number.parseInt(hex ?? short ?? long, 16);
			return code > 0x10ffff ? whole : String.fromCodePoint(code);
		},
	);
	// A NUL ends the string.
	return text.split("\0", 1)[0] ?? "";
}

/** Whether `text` has a `{` with a `,` or `..` before its `}`. */
function hasBraceList(text: string): boolean {
	return text
		.split("}")
		.slice(0, -1)
		.some((piece) => {
			const open = piece.indexOf("{");
			return open >= 0 && (piece.includes(",", open + 1) || piece.includes("..", open + 1));
		});
}

/**
 * Whether the shell may run a command in the word's own text: a subscript in arithmetic (`a[$(…)]`) is evaluated once
 * more, and so is a prompt, `PS4` of `set -x` included.
 */
function runsWhenEvaluated(word: Word): boolean {
	const inSubscript = word.text.split("]").some((piece) => {
		const open = piece.indexOf("[");
		return open >= 0 && /\$\(|`/.test(piece.slice(open));
	});
	if (inSubscript) return true;
	return (
		/^PROMPT_COMMAND(?:\[.*\])?\+?=/.test(word.text) ||
		(/^PS[0-4]\+?=/.test(word.text) && (word.dynamic || /\$\(|`/.test(word.text)))
	);
}

/** Whether the line ends in a `\` that no other `\` escapes. */
function endsInBackslash(line: string): boolean {
	let index = line.length;
	while (index > 0 && line[index - 1] === "\\") index -= 1;
	return (line.length - index) % 2 === 1;
}

interface PendingHeredoc {
	readonly delimiter: string;
	readonly expands: boolean;
	readonly stripTabs: boolean;
	readonly pipeline: number;
}

/**
 * The lexer for one command list. `segments` collects every simple command found, in source order,
 * including the ones found inside substitutions.
 */
class Lexer {
	private index = 0;
	private word: Word | undefined;
	private words: Word[] = [];
	private redirectNext: { heredoc?: { stripTabs: boolean } } | undefined;
	private pendingHeredocs: PendingHeredoc[] = [];
	private inDoubleBracket = false;
	private readonly source: string;
	private readonly depth: number;
	private readonly sink: SegmentSink;
	private pipeline: number;

	/** A redirection stands before the command name, so no keyword can follow. */
	private redirected = false;
	/** `case` without its `esac` yet: a `)` ends a pattern. */
	private cases = 0;
	/** What the `)` at the end closes: commands, or the items of `name=( … )`. */
	private readonly inside: "commands" | "items" | undefined;
	private closed = false;

	constructor(source: string, depth: number, sink: SegmentSink, start = 0, inside?: "commands" | "items") {
		if (depth > MAX_DEPTH) fail();
		this.index = start;
		this.inside = inside;
		this.source = source;
		this.depth = depth;
		this.sink = sink;
		this.pipeline = sink.newPipeline();
	}

	run(): void {
		const source = this.source;
		while (this.index < source.length && !this.closed) {
			step();
			const char = source[this.index];
			if (this.word === undefined && char === "#") {
				const start = this.index;
				while (this.index < source.length && source[this.index] !== "\n") this.index += 1;
				// An interactive shell may run what follows a `#`.
				this.sink.reader?.addLoose(source.slice(start + 1, this.index));
				continue;
			}
			if (char === " " || char === "\t") {
				this.endWord();
				this.index += 1;
				continue;
			}
			if (char === "\n") {
				this.endSegment();
				this.index += 1;
				this.readHeredocBodies();
				continue;
			}
			if (char === "\\") {
				if (source[this.index + 1] === "\n") {
					this.index += 2;
					continue;
				}
				if (this.index + 1 >= source.length) fail();
				this.append(source[this.index + 1], { quoted: true });
				this.index += 2;
				continue;
			}
			if (char === "'") {
				const end = source.indexOf("'", this.index + 1);
				if (end < 0) fail();
				this.append(source.slice(this.index + 1, end), { quoted: true });
				this.index = end + 1;
				continue;
			}
			if (char === '"') {
				this.readDoubleQuoted();
				continue;
			}
			if (char === "`") {
				this.readBackticks(false);
				continue;
			}
			if (char === "$") {
				this.readDollar(false);
				continue;
			}
			if (this.inDoubleBracket && !(this.word !== undefined && !this.word.quoted && this.word.text === "]]")) {
				this.append(char, {});
				this.index += 1;
				continue;
			}
			if ((char === "<" || char === ">") && source[this.index + 1] === "(" && this.word === undefined) {
				const end = this.readToParen(this.index + 2, "commands");
				this.append("", { dynamic: true, raw: source.slice(this.index, end) });
				this.index = end;
				continue;
			}
			if (char === "<" || char === ">") {
				this.readRedirection();
				continue;
			}
			if (char === "&") {
				if (source[this.index + 1] === ">") {
					this.endWord();
					this.index += source[this.index + 2] === ">" ? 3 : 2;
					this.redirectNext = {};
					this.redirected = true;
					continue;
				}
				this.endSegment();
				this.index += source[this.index + 1] === "&" ? 2 : 1;
				continue;
			}
			if (char === "|") {
				// `|` and `|&` pipe into the next command; `||` starts a new pipeline.
				const orList = source[this.index + 1] === "|";
				this.endSegment(!orList);
				this.index += orList || source[this.index + 1] === "&" ? 2 : 1;
				continue;
			}
			if (char === ";") {
				if (source[this.index + 1] === ";" || source[this.index + 1] === "&") this.refuse();
				this.endSegment();
				this.index += 1;
				continue;
			}
			if (char === "(") {
				this.readOpenParen();
				continue;
			}
			if (char === ")") {
				if (this.inside !== undefined && this.cases === 0) this.closed = true;
				else this.refuse();
				this.endSegment();
				this.index += 1;
				continue;
			}
			this.append(char, { part: BRACE_PART[char] });
			if (this.word !== undefined && char === "{") this.word.brace = true;
			if (this.word !== undefined && (char === "*" || char === "?" || char === "[")) this.word.glob = true;
			this.index += 1;
		}
		if (!this.closed) {
			if (this.inside !== undefined) fail();
			this.endSegment();
		}
		// A here-document with no line after it has an empty body; there is nothing left to run.
		this.pendingHeredocs = [];
	}

	private append(
		text: string,
		flags: { dynamic?: boolean; quoted?: boolean; raw?: string; name?: string; rest?: string; part?: string },
	): void {
		if (this.word === undefined) {
			this.word = {
				text: "",
				dynamic: false,
				quoted: false,
				plainPrefix: 0,
				plainEnded: false,
				brace: false,
				glob: false,
				parts: [],
			};
		}
		const word = this.word;
		const last = word.parts.length - 1;
		const part = flags.part ?? text;
		if (flags.raw !== undefined) word.parts.push({ raw: flags.raw, name: flags.name, rest: flags.rest });
		else if (typeof word.parts[last] === "string") word.parts[last] += part;
		else word.parts.push(part);
		if (flags.dynamic && word.dynamicAt === undefined) word.dynamicAt = word.text.length;
		word.text += text;
		if (flags.dynamic) word.dynamic = true;
		if (flags.quoted) word.quoted = true;
		if (flags.dynamic || flags.quoted) word.plainEnded = true;
		if (!word.plainEnded) word.plainPrefix = word.text.length;
	}

	private nested(source: string): void {
		new Lexer(source, this.depth + this.textDepth + 1, this.sink).run();
	}

	/** Reads from `start` to the `)` that closes what stands there; returns the index just past it. */
	private readToParen(start: number, inside: "commands" | "items"): number {
		const inner = new Lexer(this.source, this.depth + this.textDepth + 1, this.sink, start, inside);
		inner.run();
		// Older shells find this `)` by counting signs, comments and here-documents included. The command rules follow
		// only a text that both ways read alike.
		if (this.sink.reader === undefined && matchParen(this.source, start) !== inner.index) fail();
		return inner.index;
	}

	private readBackticks(inDoubleQuotes: boolean): void {
		const end = skipBackticks(this.source, this.index + 1);
		this.nested(unescapeBackticks(this.source.slice(this.index + 1, end - 1), inDoubleQuotes));
		this.append("", { dynamic: true, raw: this.source.slice(this.index, end) });
		this.index = end;
	}

	/** Syntax this lexer does not follow: the command is `unparsed`, unless only its words are being read. */
	private refuse(): void {
		if (this.sink.reader === undefined) fail();
	}

	private endWord(): void {
		const word = this.word;
		this.word = undefined;
		if (word === undefined) return;
		// Only `{a,b}` and `{1..3}` expand; `{}` (find's placeholder) and `{x}` stay literal.
		if (word.brace && hasBraceList(word.text)) {
			word.dynamic = true;
			word.dynamicAt ??= 0;
		}
		// `[` and `[[` are the test command and keyword, not a pattern.
		if (word.glob && word.text !== "[" && word.text !== "[[") {
			word.dynamic = true;
			word.dynamicAt ??= 0;
		}
		if (this.redirectNext?.heredoc === undefined && runsWhenEvaluated(word)) this.refuse();
		if (this.redirectNext?.heredoc === undefined) {
			const program = this.words.find((leader) => !leadsCommand(leader))?.text ?? "";
			this.sink.reader?.addWord(word, this.pipeline, program);
		}
		if (this.redirectNext !== undefined) {
			const heredoc = this.redirectNext.heredoc;
			this.redirectNext = undefined;
			if (heredoc !== undefined) {
				// Shells differ on a delimiter with a line break.
				if (word.dynamic || word.text.includes("\n")) fail();
				this.pendingHeredocs.push({
					delimiter: word.text,
					expands: !word.quoted,
					stripTabs: heredoc.stripTabs,
					pipeline: this.pipeline,
				});
			}
			return;
		}
		if (
			!word.quoted &&
			!this.redirected &&
			this.words.every((leader) => !leader.quoted && RESERVED_LEADERS.has(leader.text))
		) {
			if (word.text === "[[") this.inDoubleBracket = true;
			if (word.text === "case") this.cases += 1;
			if (word.text === "esac" && this.cases > 0) this.cases -= 1;
		}
		if (!word.quoted && word.text === "]]" && this.inDoubleBracket) this.inDoubleBracket = false;
		this.words.push(word);
	}

	private endSegment(pipesOn = false): void {
		this.endWord();
		// A redirection operator with no target is a syntax error; bash runs nothing.
		if (this.redirectNext !== undefined) this.refuse();
		this.redirectNext = undefined;
		if (this.inDoubleBracket) this.refuse();
		this.inDoubleBracket = false;
		if (this.sink.reader !== undefined) this.readDirectoryChange(this.sink.reader);
		if (this.words.length > 0 && this.inside !== "items")
			this.sink.segments.push({ words: this.words, pipeline: this.pipeline });
		this.words = [];
		this.redirected = false;
		if (!pipesOn) this.pipeline = this.sink.newPipeline();
	}

	/** `cd` without a directory goes home, and `cd -` back to the last one. */
	private readDirectoryChange(reader: WordReader): void {
		const at = this.words.findLastIndex((word) => DIRECTORY_CHANGES.has(word.text));
		const operands = this.words.slice(at + 1);
		if (at < 0 || operands.some((word) => word.dynamic || !word.text.startsWith("-"))) return;
		reader.add([operands.some((word) => word.text === "-") ? "~-" : "~"], "cd");
	}

	private readDoubleQuoted(): void {
		const source = this.source;
		this.append("", { quoted: true });
		this.index += 1;
		while (this.index < source.length) {
			const char = source[this.index];
			if (char === '"') {
				this.index += 1;
				return;
			}
			if (char === "\\") {
				const next = source[this.index + 1];
				if (next === undefined) fail();
				if (next === "\n") {
					this.index += 2;
					continue;
				}
				this.append('$`"\\'.includes(next) ? next : `\\${next}`, {});
				this.index += 2;
				continue;
			}
			if (char === "`") {
				this.readBackticks(true);
				continue;
			}
			if (char === "$") {
				this.readDollar(true);
				continue;
			}
			this.append(char, {});
			this.index += 1;
		}
		fail();
	}

	/** `$…` in or out of double quotes: substitutions are searched, every expansion is dynamic. */
	private readDollar(inDoubleQuotes: boolean): void {
		const source = this.source;
		const next = source[this.index + 1];
		if (next === "(" && source[this.index + 2] === "(" && isArithmetic(source, this.index + 1)) {
			const end = matchParen(source, this.index + 2);
			this.nestedText(source.slice(this.index + 3, end - 2));
			this.append("", { dynamic: true, raw: source.slice(this.index, end) });
			this.index = end;
			return;
		}
		if (next === "(") {
			const end = this.readToParen(this.index + 2, "commands");
			this.append("", { dynamic: true, raw: source.slice(this.index, end) });
			this.index = end;
			return;
		}
		if (next === "{") {
			this.readBraceExpansion(inDoubleQuotes);
			return;
		}
		if (next === "'" && !inDoubleQuotes) {
			const end = skipAnsiC(source, this.index + 2);
			const body = source.slice(this.index + 2, end - 1);
			const text = decodeAnsiC(body);
			// Shells differ on these escapes, so the command rules take their value as unknown.
			if (/\\(?:[uUc]|x\{)/.test(body)) this.append("", { dynamic: true, quoted: true, part: text });
			else this.append(text, { quoted: true });
			this.index = end;
			return;
		}
		if (next !== undefined && (NAME_CHAR.test(next) || "@*#?$!-".includes(next))) {
			let index = this.index + 1;
			if (NAME_CHAR.test(next) && !/[0-9]/.test(next)) {
				while (index < source.length && NAME_CHAR.test(source[index])) index += 1;
			} else {
				index += 1;
			}
			this.append("", {
				dynamic: true,
				raw: source.slice(this.index, index),
				name: source.slice(this.index + 1, index),
			});
			this.index = index;
			return;
		}
		// `$"…"` is a translated string: the `$` is not part of it.
		if (next === '"' && !inDoubleQuotes) this.append("", { quoted: true });
		else this.append("$", {});
		this.index += 1;
	}

	/** `${…}`: its body is searched for commands, and a word in it is a word of its own. */
	private readBraceExpansion(inDoubleQuotes: boolean): void {
		const source = this.source;
		const start = this.index;
		const head = /\$\{([!#]?)([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])?/y;
		head.lastIndex = start;
		const [opening, prefix, name] = head.exec(source) ?? fail();
		// In double quotes a `'` quotes nothing, except in the pattern of `#`, `%`, `/`, `^` and `,`.
		const operator = source[start + opening.length];
		const quotes = !inDoubleQuotes || (operator !== undefined && "#%/^,".includes(operator));
		const word = this.word;
		this.word = undefined;
		this.index = start + opening.length;
		while (source[this.index] !== "}") {
			step();
			const char = source[this.index];
			if (char === undefined) fail();
			if (char === "\\") {
				this.index += 2;
			} else if (char === "'") {
				const end = source.indexOf("'", this.index + 1);
				// Older shells do quote here: only a text both read alike is followed.
				if (end < 0 || (!quotes && /[}"]/.test(source.slice(this.index, end)))) fail();
				// A subscript is evaluated once more, so its quoted text can still run a command.
				if (quotes) this.nestedText(source.slice(this.index + 1, end));
				this.index = quotes ? end + 1 : this.index + 1;
			} else if (char === '"') {
				this.readDoubleQuoted();
			} else if (char === "`") {
				this.readBackticks(inDoubleQuotes);
			} else if (char === "$") {
				this.readDollar(inDoubleQuotes);
			} else {
				this.index += 1;
			}
		}
		const rest = source.slice(start + opening.length, this.index);
		this.index += 1;
		this.word = word;
		// `@P` runs the commands in the value.
		if (/@P$/.test(rest)) this.refuse();
		const value = /^(?:\[[^\]]*\])?:?[-=+?](.*)$/s.exec(rest)?.[1];
		if (value !== undefined) this.sink.readApart(value, this.depth + this.textDepth + 1);
		this.append("", {
			dynamic: true,
			raw: source.slice(start, this.index),
			name: prefix === "" ? name : undefined,
			rest,
		});
	}

	/** Searches text that is not a command list (a `${…}` body, a here-document) for substitutions. */
	private textDepth = 0;

	private nestedText(text: string): void {
		this.textDepth += 1;
		if (this.depth + this.textDepth > MAX_DEPTH) fail();
		try {
			this.scanText(text);
		} finally {
			this.textDepth -= 1;
		}
	}

	private scanText(text: string): void {
		new Lexer(text, this.depth + this.textDepth, this.sink).readText();
	}

	/** Reads the substitutions in this lexer's text, where a quote is a plain character. */
	private readText(): void {
		while (this.index < this.source.length) {
			step();
			const char = this.source[this.index];
			if (char === "`") this.readBackticks(false);
			else if (char === "$") this.readDollar(true);
			else this.index += char === "\\" ? 2 : 1;
		}
	}

	private readRedirection(): void {
		const source = this.source;
		this.redirected = true;
		const word = this.word;
		// Digits or a `{name}` right before the operator are where its file descriptor goes, not an argument.
		if (word !== undefined && !word.quoted && !word.dynamic && DESCRIPTOR.test(word.text)) {
			this.word = undefined;
		} else {
			this.endWord();
		}
		const char = source[this.index];
		const next = source[this.index + 1];
		if (char === "<" && next === "<" && source[this.index + 2] === "<") {
			this.index += 3;
			this.redirectNext = {};
			return;
		}
		if (char === "<" && next === "<") {
			const stripTabs = source[this.index + 2] === "-";
			this.index += stripTabs ? 3 : 2;
			this.redirectNext = { heredoc: { stripTabs } };
			return;
		}
		this.index += 1;
		if (char === ">" && (next === ">" || next === "|" || next === "&")) this.index += 1;
		else if (char === "<" && (next === ">" || next === "&")) this.index += 1;
		this.redirectNext = {};
	}

	private readOpenParen(): void {
		const source = this.source;
		const word = this.word;
		if (word !== undefined) {
			// `name=( … )` is an array assignment; any other `word(` is a function definition or a syntax error.
			if (word.quoted || !/^[A-Za-z_][A-Za-z0-9_]*\+?=$/.test(word.text)) this.refuse();
			const end = this.readToParen(this.index + 1, "items");
			this.append("", { dynamic: true, raw: source.slice(this.index, end) });
			this.index = end;
			return;
		}
		if (source[this.index + 1] === "(" && isArithmetic(source, this.index)) {
			const end = matchParen(source, this.index + 1);
			this.nestedText(source.slice(this.index + 2, end - 2));
			this.index = end;
			return;
		}
		this.endSegment();
		this.index = this.readToParen(this.index + 1, "commands");
	}

	private readHeredocBodies(): void {
		const source = this.source;
		for (const heredoc of this.pendingHeredocs) {
			const body: string[] = [];
			let pending = "";
			for (;;) {
				if (this.index >= source.length) {
					if (pending !== "") body.push(pending);
					break;
				}
				const lineEnd = source.indexOf("\n", this.index);
				const end = lineEnd < 0 ? source.length : lineEnd;
				const raw = pending + source.slice(this.index, end);
				this.index = lineEnd < 0 ? source.length : lineEnd + 1;
				// Where expansions are read, a line join comes before the search for the delimiter.
				if (heredoc.expands && lineEnd >= 0 && endsInBackslash(raw)) {
					pending = raw.slice(0, -1);
					continue;
				}
				pending = "";
				const line = heredoc.stripTabs ? raw.replace(/^\t+/, "") : raw;
				if (line === heredoc.delimiter) break;
				body.push(line);
			}
			this.sink.reader?.script(body.join("\n"), heredoc.pipeline);
			if (heredoc.expands) this.nestedText(body.join("\n"));
		}
		this.pendingHeredocs = [];
	}
}

const RESERVED_LEADERS = new Set(["!", "{", "}", "if", "then", "else", "elif", "fi", "do", "done", "while", "until"]);
const UNSUPPORTED_LEADERS = new Set(["case", "esac", "function", "coproc"]);
const LOOP_HEADERS = new Set(["for", "select"]);
const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh", "mksh", "ash", "yash", "posh", "fish", "csh", "tcsh"]);

/** Whether the word after `word` can still be the name of the command. */
const leadsCommand = (word: Word): boolean =>
	RESERVED_LEADERS.has(word.text) || isAssignment(word) || word.text === "builtin" || word.text === "command";

const DIRECTORY_CHANGES = new Set(["cd", "chdir", "pushd"]);

/** Programs besides the shells that split a text they are given into a command or its words. */
const SCRIPT_RUNNERS = new Set([
	"eval",
	"su",
	"runuser",
	"trap",
	"alias",
	"watch",
	"env",
	"script",
	"parallel",
	"xargs",
]);

function runsScripts(text: string): boolean {
	const name = pathBasename(text).replace(/(\.exe|[0-9.-]+)$/i, "");
	return SHELLS.has(name) || SCRIPT_RUNNERS.has(name) || name === "rbash" || text === "$SHELL";
}

/** One command line the permission system decides, with the words and context it was built from. */
interface Entry {
	readonly line: string[];
	readonly name: string;
	readonly nameSpelling: string;
	readonly words: readonly Word[];
	readonly wrappers: readonly BashCommandWrapper[];
	readonly pipeline: number;
}

/** Where a simple command sits: the wrappers around it (outermost first) and its pipeline. */
interface Place {
	readonly wrappers: readonly BashCommandWrapper[];
	readonly pipeline: number;
}

type Expand = (words: readonly Word[], out: Entry[], place: Place) => void;

/** Options a wrapper takes: `true` = a flag alone, `"value"` = a flag followed by one value. */
type OptionTable = Readonly<Record<string, true | "value">>;

const opts = (flags: string, values = ""): OptionTable => ({
	...Object.fromEntries(
		flags
			.split(" ")
			.filter(Boolean)
			.map((name) => [name, true as const]),
	),
	...Object.fromEntries(
		values
			.split(" ")
			.filter(Boolean)
			.map((name) => [name, "value" as const]),
	),
});

/**
 * Skips a wrapper's options and returns the index of the wrapped command's first word, or
 * `words.length` when there is none. An option the table does not list makes the command unparsed:
 * guessing whether it takes a value could hide the wrapped command.
 */
function skipOptions(words: readonly Word[], start: number, table: OptionTable): number {
	let index = start;
	while (index < words.length) {
		const word = words[index];
		if (word.dynamic) fail();
		const text = word.text;
		if (text === "--") return index + 1;
		if (!text.startsWith("-") || text === "-") return index;
		if (text.startsWith("--")) {
			const separator = text.indexOf("=");
			const name = separator < 0 ? text : text.slice(0, separator);
			const kind = table[name];
			if (kind === undefined) fail();
			index += kind === "value" && separator < 0 ? 2 : 1;
			continue;
		}
		if (table[text] === "value") {
			index += 2;
			continue;
		}
		if (table[text] === true) {
			index += 1;
			continue;
		}
		// A cluster of single-letter flags (`-lc`), where only the last may take a value (`-un`).
		const letters = text.slice(1).split("");
		let consumed = 1;
		for (const [position, letter] of letters.entries()) {
			const kind = table[`-${letter}`];
			if (kind === undefined) {
				// Numeric options such as `nice -5`.
				if (/^-[0-9]+$/.test(text) && table["-N"] === true) break;
				fail();
			}
			if (kind === "value") {
				if (position === letters.length - 1) consumed = 2;
				break;
			}
		}
		index += consumed;
	}
	return index;
}

const WRAPPER_OPTIONS: Readonly<Record<string, OptionTable>> = {
	command: opts("-p -v -V"),
	builtin: opts(""),
	exec: opts("-c -l", "-a"),
	nohup: opts(""),
	time: opts("-p -l -v -a --portability --verbose --append", "-o -f --output --format"),
	nice: opts("-N", "-n --adjustment"),
	stdbuf: opts("", "-i -o -e --input --output --error"),
	caffeinate: opts("-d -i -m -s -u", "-t -w"),
	sudo: opts(
		"-A -b -E -H -K -k -n -P -S -V -v --askpass --background --preserve-env --set-home --non-interactive --stdin",
		"-u -g -h -p -C -D -r -t -U -T --user --group --host --prompt --close-from --chdir --role --type --other-user --command-timeout",
	),
	doas: opts("-n -s", "-u -C"),
	setsid: opts("-c -f -w --ctty --fork --wait"),
	ionice: opts("-t --ignore", "-c -n --class --classdata"),
};

const ENV_OPTIONS = opts("-i -0 -v --ignore-environment --null --debug", "-u -C --unset --chdir");
const TIMEOUT_OPTIONS = opts("-v --preserve-status --foreground --verbose", "-s -k --signal --kill-after");
const XARGS_OPTIONS = opts(
	"-0 -r -t -p -x -o --null --no-run-if-empty --verbose --interactive --exit --open-tty",
	"-I -L -n -P -s -d -E -a --max-lines --max-args --max-procs --max-chars --delimiter --eof --arg-file --replace --process-slot-var",
);
const SHELL_OPTIONS = opts(
	"-e -u -x -v -f -n -l -i -s -p -a -b -h -k -m -B -C -E -H -P -T --login --norc --noprofile --posix --restricted --noediting -c",
	"-o -O --rcfile --init-file",
);

const pathBasename = (text: string) => {
	const parts = text.split("/");
	return parts[parts.length - 1] ?? text;
};

/**
 * Turns one simple command's words into the command lines it runs: the wrapper's own name first,
 * then the wrapped command, recursively. Every name is reduced to its basename.
 */
const expandSimpleCommand: Expand = (input, out, place) => {
	let words = input;
	// Leading assignments and reserved words do not name the command.
	let start = 0;
	while (start < words.length) {
		const word = words[start];
		if (!word.quoted && RESERVED_LEADERS.has(word.text)) {
			start += 1;
			continue;
		}
		if (!word.quoted && UNSUPPORTED_LEADERS.has(word.text)) fail();
		if (isAssignment(word)) {
			start += 1;
			continue;
		}
		break;
	}
	words = words.slice(start);
	const first = words[0];
	if (first === undefined) return;
	if (!first.quoted && LOOP_HEADERS.has(first.text)) {
		// `for NAME [in WORDS]` and `for (( … ))` run nothing themselves; substitutions in them were already found.
		if (words.length === 1 || words.length === 2 || words[2]?.text === "in") return;
		fail();
	}
	if (first.dynamic || first.text === "") fail();
	const name = pathBasename(first.text);
	if (name === "") fail();
	const rest = words.slice(1);
	const line = [name, ...rest.map((word) => word.text)];
	const own: Entry = { line, name, nameSpelling: first.text, words: rest, ...place };
	/** The wrapper's own entry: its name alone, as the permission line has always had it. */
	const wrapperEntry: Entry = { line: [name], name, nameSpelling: first.text, words: [], ...place };
	const inside: Place = {
		wrappers: [...place.wrappers, { name, words: rest.map(publicWord) }],
		pipeline: place.pipeline,
	};
	const expandScript = (script: string) => {
		for (const segment of lexSegments(script))
			expandSimpleCommand(segment.words, out, { ...inside, pipeline: segment.pipeline });
	};

	if (SHELLS.has(name)) {
		out.push(wrapperEntry);
		const commandIndex = shellCommandIndex(rest);
		if (commandIndex === undefined) {
			out.push(own);
			return;
		}
		const script = rest[commandIndex];
		if (script === undefined || script.dynamic) fail();
		expandScript(script.text);
		return;
	}
	if (name === "eval") {
		out.push(wrapperEntry);
		if (rest.some((word) => word.dynamic)) fail();
		const args = rest[0]?.text === "--" ? rest.slice(1) : rest;
		expandScript(args.map((word) => word.text).join(" "));
		return;
	}
	if (name === "su") {
		out.push(wrapperEntry);
		const script = suCommand(rest);
		if (script === undefined) return;
		expandScript(script);
		return;
	}
	if (name === "trap") {
		out.push(wrapperEntry);
		const scriptIndex = rest.findIndex((word) => !word.text.startsWith("-"));
		const script = scriptIndex < 0 ? undefined : rest[scriptIndex];
		if (script === undefined) return;
		if (script.dynamic) fail();
		expandScript(script.text);
		return;
	}
	if (name === "env") {
		out.push(wrapperEntry);
		if (rest.some((word) => !word.dynamic && (word.text === "-S" || word.text.startsWith("--split-string")))) fail();
		let index = skipOptions(rest, 0, ENV_OPTIONS);
		// env itself, not the shell, reads these: any NAME=VALUE word, quoted or not, is an assignment.
		while (index < rest.length && !rest[index].dynamic && /^[^=]+=/.test(rest[index].text)) index += 1;
		expandSimpleCommand(rest.slice(index), out, inside);
		return;
	}
	if (name === "timeout") {
		out.push(wrapperEntry);
		const index = skipOptions(rest, 0, TIMEOUT_OPTIONS);
		// The first operand is the duration.
		expandSimpleCommand(rest.slice(index + 1), out, inside);
		return;
	}
	if (name === "xargs") {
		out.push(wrapperEntry);
		expandSimpleCommand(rest.slice(skipOptions(rest, 0, XARGS_OPTIONS)), out, inside);
		return;
	}
	if (name === "find") {
		out.push(own);
		// find reads its words after quote removal, so a quoted action is still an action.
		if (rest.some((word) => word.dynamic)) fail();
		for (let index = 0; index < rest.length; index += 1) {
			if (!["-exec", "-execdir", "-ok", "-okdir"].includes(rest[index].text)) continue;
			let end = index + 1;
			while (end < rest.length && rest[end].text !== ";" && rest[end].text !== "+") end += 1;
			if (end >= rest.length) fail();
			expandSimpleCommand(rest.slice(index + 1, end), out, inside);
			index = end;
		}
		return;
	}
	const wrapperOptions = WRAPPER_OPTIONS[name];
	if (wrapperOptions !== undefined) {
		out.push(wrapperEntry);
		expandSimpleCommand(rest.slice(skipOptions(rest, 0, wrapperOptions)), out, inside);
		return;
	}
	out.push(own);
};

/** The command string `su` runs (`-c`, `--command`, `--session-command`, or `c` in a flag cluster), if any. */
function suCommand(rest: readonly Word[]): string | undefined {
	for (let index = 0; index < rest.length; index += 1) {
		const word = rest[index];
		const text = word.text;
		const long = /^--(session-)?command(=|$)/.exec(text);
		if (long) {
			const value = long[2] === "=" ? text.slice(long[0].length) : rest[index + 1]?.text;
			const source = long[2] === "=" ? word : rest[index + 1];
			if (value === undefined || source === undefined || source.dynamic) fail();
			return value;
		}
		if (/^-[A-Za-z]*c/.test(text) && !text.startsWith("--")) {
			const attached = text.slice(text.indexOf("c") + 1);
			const source = attached === "" ? rest[index + 1] : word;
			if (source === undefined || source.dynamic) fail();
			return attached === "" ? source.text : attached;
		}
	}
	return undefined;
}

/** The index (in `rest`) of a shell's `-c` command string, or undefined when it reads a file or stdin. */
function shellCommandIndex(rest: readonly Word[]): number | undefined {
	let index = 0;
	let hasCommandFlag = false;
	while (index < rest.length) {
		const word = rest[index];
		if (word.dynamic) fail();
		const text = word.text;
		if (text === "--" || text === "-") {
			index += 1;
			break;
		}
		if (!text.startsWith("-") && !text.startsWith("+")) break;
		if (text.startsWith("--")) {
			const kind = SHELL_OPTIONS[text.split("=")[0]];
			if (kind === undefined) fail();
			index += kind === "value" && !text.includes("=") ? 2 : 1;
			continue;
		}
		const letters = text.slice(1);
		if (letters.includes("c")) hasCommandFlag = true;
		for (const letter of letters) if (SHELL_OPTIONS[`-${letter}`] === undefined) fail();
		index += letters.includes("o") || letters.includes("O") ? 2 : 1;
	}
	return hasCommandFlag ? index : undefined;
}

function lexSegments(command: string): LexedSegment[] {
	const sink = new SegmentSink();
	new Lexer(command, 0, sink).run();
	return sink.segments;
}

function publicWord(word: Word): BashCommandWord {
	return {
		text: word.text,
		dynamic: word.dynamic,
		quoted: word.quoted,
		literalPrefix: word.dynamicAt === undefined ? word.text : word.text.slice(0, word.dynamicAt),
	};
}

/**
 * Every entry `command` would run, or `undefined` when any part of it is outside what this lexer understands. A shell
 * joins lines before it looks for signs and names, so the joined text has to give the same commands.
 */
function analyze(command: string): Entry[] | undefined {
	steps = 0;
	const entries = analyzeText(command);
	if (entries === undefined || !command.includes("\\\n")) return entries;
	const joined = analyzeText(joinLines(command));
	const lines = (list: readonly Entry[]) => JSON.stringify(list.map((entry) => entry.line.map(joinLines)));
	return joined !== undefined && lines(joined) === lines(entries) ? entries : undefined;
}

const joinLines = (text: string): string => text.replaceAll("\\\n", "");

function analyzeText(command: string): Entry[] | undefined {
	if (command.length > MAX_COMMAND_LENGTH) return undefined;
	try {
		const out: Entry[] = [];
		for (const segment of lexSegments(command))
			expandSimpleCommand(segment.words, out, { wrappers: [], pipeline: segment.pipeline });
		return out;
	} catch {
		// Fail closed: a parse failure, the depth or step budget, or a runtime error (a deep stack)
		// all mean `unparsed`, which no command-specific rule can allow.
		return undefined;
	}
}

/**
 * Every simple command `command` would run, each as its normalized words (command name first), in
 * source order; or `unparsed` when any part of the command is outside what this lexer understands.
 */
export function analyzeBashCommand(command: string): BashCommandAnalysis {
	const entries = analyze(command);
	return entries === undefined
		? { kind: "unparsed" }
		: { kind: "parsed", segments: entries.map((entry) => entry.line) };
}

/**
 * The same simple commands as `analyzeBashCommand`, with each one's words (dynamic and quoted flags kept), the
 * spelling of its name, the wrappers around it and its pipeline. Each segment's `[name, ...words]` is exactly the
 * line `analyzeBashCommand` returns for it.
 */
export function analyzeBashCommandWords(command: string): BashCommandWordsAnalysis {
	const entries = analyze(command);
	if (entries === undefined) return { kind: "unparsed" };
	return {
		kind: "parsed",
		segments: entries.map((entry) => ({
			name: entry.name,
			nameSpelling: entry.nameSpelling,
			nameIsPath: entry.nameSpelling.includes("/"),
			words: entry.words.map(publicWord),
			wrappers: entry.wrappers,
			pipeline: entry.pipeline,
		})),
	};
}

/** Lexer steps the last `analyzeBashCommand` call used (for scaling tests). */
export function lastAnalysisSteps(): number {
	return steps;
}

/**
 * Candidate command names for a command the lexer could not parse, used only so a deny rule still
 * matches: every plain word, at every position, read as the start of a command.
 */
export function bestEffortCommandLines(command: string): string[][] {
	const words = command
		.split(/[\s;&|()<>`$'"{}\\]+/)
		.filter((word) => /^[A-Za-z0-9._+/-]+$/.test(word))
		.map(pathBasename)
		.filter((word) => word !== "");
	return words.map((_word, index) => words.slice(index, index + CANDIDATE_WORDS));
}

/** Characters the reader may visit for one command: a longer read answers `complete: false`. */
const MAX_READ_STEPS = 400_000;

/**
 * Every word `command` makes a shell read, wherever it stands: arguments, redirection targets, assigned values, loop
 * items, and the same inside substitutions, compound commands and texts another shell may run. A word of a text no
 * shell is seen to run is a `guess`. `complete` is false when some of the command could not be read to its end, so
 * `words` may lack some.
 */
export function readBashWords(command: string): { words: readonly BashReadWord[]; complete: boolean } {
	steps = MAX_STEPS - MAX_READ_STEPS;
	const reader = new WordReader();
	const read = ({ text, guess }: { text: string; guess: boolean }) => {
		reader.guess = guess;
		try {
			new Lexer(text, 0, new SegmentSink(reader)).run();
		} catch {
			if (guess) reader.addLoose(text);
			// Text without any of these names no path outside a folder.
			else if (/[/~$\\`]|\.\./.test(text)) reader.complete = false;
		}
		return reader.takeScripts();
	};
	// A line join can stand inside a name or an operator, so the joined text is read too.
	let texts = [...new Set([command, joinLines(command)])].map((text) => ({ text, guess: false }));
	for (let depth = 0; texts.length > 0 && depth < MAX_DEPTH; depth += 1) texts = texts.flatMap(read);
	return { words: reader.words, complete: reader.complete && texts.length === 0 && steps <= MAX_STEPS };
}
