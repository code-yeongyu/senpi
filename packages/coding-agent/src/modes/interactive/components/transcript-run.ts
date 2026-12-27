import type { Component } from "@earendil-works/pi-tui";

/**
 * What rebuilds a run of transcript children from the session. Opaque to the transcript containers: the interactive
 * mode keeps the ids of the entries the run was built from and the replay state it started in, never their content.
 */
export interface TranscriptRunSource {
	/** Session entries the run was built from. */
	readonly entryCount: number;
}

export interface TranscriptSegment {
	readonly source: TranscriptRunSource;
	readonly children: readonly Component[];
}

/**
 * Rebuilds transcript children from session data. The interactive mode installs one on its transcript; without it every
 * child stays materialized and the transcript containers behave exactly as before.
 */
export interface TranscriptMaterializer {
	/**
	 * The segment `child` belongs to, when that whole segment may be dropped now and rebuilt later from the session: it
	 * is settled, holds no live or locally toggled component, and was built by the replay path from session entries.
	 */
	segmentOf(child: Component): TranscriptSegment | undefined;
	/**
	 * Rebuilds a dormant run's children from the session. Re-reading entries is asynchronous; resolves `undefined` when
	 * the session can no longer give them back (the run then stays dormant, see `DormantTranscriptRun.lost`).
	 */
	rebuild(source: TranscriptRunSource): Promise<TranscriptSegment | undefined>;
	/** The segment's children were dropped for a dormant run: the materializer must not keep them either. */
	released(source: TranscriptRunSource): void;
	/** The children `rebuild` returned for `source` took its dormant run's place in the transcript. */
	landed(source: TranscriptRunSource): void;
	/** The transcript was cleared: every child it held, built or dormant, is gone. */
	cleared(): void;
}

/** OSC 133 zone markers a row starts with; prompt navigation finds prompts by them, so blank reserved rows keep them. */
const OSC133_ZONE_PREFIX = /^(?:\x1b\]133;[ABC](?:\x07|\x1b\\))+/;

export function zonePrefixesOf(lines: readonly string[]): (readonly [row: number, prefix: string])[] {
	const zones: (readonly [number, string])[] = [];
	for (let row = 0; row < lines.length; row++) {
		const prefix = OSC133_ZONE_PREFIX.exec(lines[row] ?? "")?.[0];
		if (prefix !== undefined) zones.push([row, prefix]);
	}
	return zones;
}

export function reservedRows(height: number, zones: readonly (readonly [number, string])[]): string[] {
	const rows = new Array<string>(Math.max(0, height)).fill("");
	for (const [row, prefix] of zones) if (row < rows.length) rows[row] = prefix;
	return rows;
}

/**
 * Placeholder for a run of transcript children whose components were dropped above the main-screen window. It keeps
 * only the rebuild source and the number of messages it stands for. It is never measured or painted: the transcript
 * rebuilds it from the session before anything shows it (see `ProgressiveTranscriptContainer`).
 */
export class DormantTranscriptRun implements Component {
	readonly source: TranscriptRunSource;
	/** Non-spacer transcript children it replaced, as the main-screen history marker counts them. */
	readonly messageCount: number;
	/** The session could not give its entries back: it stays dormant and is not asked for again. */
	lost = false;

	constructor(source: TranscriptRunSource, messageCount: number) {
		this.source = source;
		this.messageCount = messageCount;
	}

	render(): string[] {
		return [];
	}

	invalidate(): void {}
}
