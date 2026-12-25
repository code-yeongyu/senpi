import type { OmoTerminal } from "./terminal.ts";

/** One user action to measure. Each file under paths/ exports one of these as `path`; run.ts finds it by itself. */
export interface PathDefinition {
	readonly id: string;
	/** Position in the run and in the report, lowest first. */
	readonly rank: number;
	/** What the user does, and which two observed moments bound the wall time. */
	readonly action: string;
	/** Takes one sample of every variant. The driver calls it --runs times. */
	run(session: PathSession): Promise<void>;
}

export interface PathSession {
	/** Runs `body` in its own home, agent dir and model server. An error becomes a failed row. */
	sample(options: SampleOptions, body: (sample: Sample) => Promise<Measurement>): Promise<void>;
}

export interface SampleOptions {
	readonly variant: string;
	/** Scripted model answers, one per request; the last one repeats. */
	readonly turns?: readonly ModelTurn[];
}

export interface ModelTurn {
	readonly text: string;
	/** Split the text into this many stream chunks, `chunkDelayMs` apart. */
	readonly chunks?: number;
	readonly chunkDelayMs?: number;
}

export interface Sample {
	/** Starts omo in a new pseudo-terminal, optionally on a session file from `seedSession`. */
	open(sessionFile?: string): OmoTerminal;
	/** Writes a session with this many messages into the sample's home and returns its file. */
	seedSession(messages: number): string;
	/** Empties the OS page cache. Throws where the driver may not do that. */
	dropPageCache(): void;
}

/** What one sample measured: one value per action, or one mean per action where only the total is observable. */
export interface Measurement {
	readonly actions: number;
	readonly metrics: Readonly<Record<string, readonly number[]>>;
}
