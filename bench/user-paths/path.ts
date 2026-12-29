import type { LargeSession } from "./large-session.ts";
import type { Mode, OmoTerminal } from "./terminal.ts";
import type { RankedPathName } from "./ranked-paths.ts";

/** One user action to measure. Each file under paths/ exports one of these as `path`; run.ts finds it by itself. */
export interface PathDefinition {
	readonly id: string;
	/** Position in the run and in the report, lowest first: the plan's rank of the ranked path it measures. */
	readonly rank: number;
	/** The plan's ranked user path this driver measures, by name. */
	readonly ranked: RankedPathName;
	/** What the user does, and which two observed moments bound the wall time. */
	readonly action: string;
	/** Takes one sample of every variant. The driver calls it --runs times. */
	run(session: PathSession): Promise<void>;
}

/** Where a command a driver runs finds omo: the checkout under test and the mode. */
export interface PathTarget {
	readonly omoRoot: string;
	readonly mode: Mode;
}

export interface PathSession {
	/** The omo checkout under test and the mode. Commands a driver runs take them from here, not from argv. */
	readonly target: PathTarget;
	/** Runs `body` in its own home, agent dir and model server. An error becomes a failed row. */
	sample(options: SampleOptions, body: (sample: Sample) => Promise<Measurement>): Promise<void>;
}

export interface SampleOptions {
	readonly variant: string;
	/** Scripted model answers, one per request; the last one repeats. */
	readonly turns?: readonly ModelTurn[];
	/** Context window of the mock model in tokens; absent keeps the default. */
	readonly contextWindow?: number;
}

/** Give a turn text, tool calls, or both; the tool calls come after the text. */
export interface ModelTurn {
	readonly text?: string;
	/** Split the text into this many stream chunks, `chunkDelayMs` apart. */
	readonly chunks?: number;
	readonly chunkDelayMs?: number;
	readonly toolCalls?: readonly ToolCall[];
}

export interface ToolCall {
	readonly id: string;
	/** A tool that omo offers the model. omo has no bash tool of its own: an `eval` cell calls `tool.bash`. */
	readonly name: string;
	readonly args: object;
}

/** One agent turn as the fake model server saw it. Times are performance.now() values of the driver. */
export interface ModelRequest {
	/** The last byte of the request had arrived. */
	readonly receivedAt: number;
	/** Resolves with the moment the last byte of the answer was handed to the operating system. */
	readonly answeredAt: Promise<number>;
	/** Bytes of the request body the server read. */
	readonly bytes: number;
	/** How many messages the request body carried. */
	readonly messageCount: number;
	/** Text characters across all messages of the request. */
	readonly textChars: number;
	/** The last message only: the prompt or the tool result a check looks at. The rest is never kept. */
	readonly last: ModelMessage | undefined;
}

export interface ModelMessage {
	readonly role: string;
	readonly text: string;
}

/** What omo recorded in its session file about one finished `eval` cell. */
export interface CellRun {
	readonly callId: string;
	readonly wallMs: number;
	/** Run time of each tool the cell called. */
	readonly toolMs: readonly number[];
}

export interface Sample {
	/** The directory omo works in. */
	readonly cwd: string;
	/** Starts omo in a new pseudo-terminal, optionally on a session file from `seedSession`. */
	open(sessionFile?: string): OmoTerminal;
	/** Writes a session with this many messages into the sample's home and returns its file. */
	seedSession(messages: number): string;
	/** Writes an alternating session of about this many bytes into the sample's home. */
	seedLargeSession(bytes: number): LargeSession;
	/** The `eval` cells recorded so far, oldest first. omo records no run time for its other tools. */
	cellRuns(): readonly CellRun[];
	/** Empties the OS page cache. Throws where the driver may not do that. */
	dropPageCache(): void;
}

/** What one sample measured: one value per action, or one mean per action where only the total is observable. */
export interface Measurement {
	readonly actions: number;
	readonly metrics: Readonly<Record<string, readonly number[]>>;
}
