import { serializeJsonLine } from "./jsonl.ts";
import { type FrozenFrames, FrozenFramesCursor, type LegacyViewCursor } from "./legacy-view-cursor.ts";
import { observeLifecycleDelivery } from "./lifecycle-delivery.ts";
import { carriesMedia, omitNormalInlineMedia } from "./media-placeholders.ts";
import { supersededUpdate } from "./session-event-writer-compaction.ts";

/**
 * A replayable snapshot record.
 *
 * A live record keeps the writer's normalized copy and encodes it only when a cursor reads it, so a terminal
 * with no attached client pays no serialization per streamed chunk. `placeholderLine` is the `media_placeholders`
 * variant the writer supplied when a capable connection was attached at emission; a connection that attaches
 * later derives that variant from the record on its first read (only for a type that can carry media -
 * every `message_update` partial replays its line with no media walk at all).
 * A superseded delta keeps its delta and position; its cumulative fields are gone, so it holds the delta-only
 * line built when the newer record arrived (senpi#4239): the store holds every delta but only one cumulative
 * message.
 */
type LiveSnapshot = {
	readonly kind: "record";
	readonly value: Record<string, unknown>;
	readonly hasMessage: boolean;
	readonly mayCarryMedia: boolean;
	readonly placeholderLine?: string | (() => Promise<string>);
	/** The record's line, built on first read and kept for later cursors and resync reads. */
	text?: string;
	/** The placeholder line derived for a capability-holding late reader, once it read it. */
	placeholderText?: string;
};

/** A superseded delta: its cumulative fields are null, so it carries no media either. */
type SupersededSnapshot = {
	readonly kind: "line";
	readonly line: string;
	readonly placeholderLine: string;
	readonly hasMessage: false;
	readonly mayCarryMedia: false;
};

type SnapshotRecord = LiveSnapshot | SupersededSnapshot;

/** A remembered record's ready-made placeholder variant, if the writer had one at emission. */
type PlaceholderLine = string | (() => Promise<string>);

/** The line of a live record, built on first read; a superseded one already holds its delta-only line. */
function snapshotText(record: SnapshotRecord): string {
	if (record.kind === "line") return record.line;
	record.text ??= serializeJsonLine(record.value);
	return record.text;
}

/** The placeholder variant of a remembered record, derived and memoized on first use. */
function snapshotPlaceholderLine(record: SnapshotRecord): string | Promise<string> {
	if (record.kind === "line") return record.line;
	if (typeof record.placeholderLine === "function") return record.placeholderLine();
	if (record.placeholderLine !== undefined) return record.placeholderLine;
	if (record.placeholderText !== undefined) return record.placeholderText;
	if (!record.mayCarryMedia) return snapshotText(record);
	// The placeholder variant comes from the frozen line, like every other replay byte: the retained record is
	// never read live, and a second capable replay reuses only the derived string.
	const source: unknown = JSON.parse(snapshotText(record));
	const redacted =
		typeof source === "object" && source !== null && !Array.isArray(source) ? omitNormalInlineMedia(source) : source;
	record.placeholderText = redacted === source ? snapshotText(record) : serializeJsonLine(redacted);
	return record.placeholderText;
}

/** The legacy frames a cut is read in: lifecycle, the active message's records, then the open questions. */
export interface FrozenAttachView {
	readonly placeholders: boolean;
	readonly now: number;
	readonly onRelease: () => void;
}

/**
 * Today's retained replay source, kept only for a session that owns no acceptance lane (RULING-25 Q5: an
 * externally constructed session keeps today's retention until its legacy adapter is ruled); a lane-owned session
 * is never written here, its late peers read the frozen compact current-state view (`compact-legacy-view.ts`).
 */
export class LegacyReplayStore {
	private readonly sessionSnapshots = new Map<string, SnapshotRecord[]>();
	private readonly lifecycleSnapshots = new Map<string, SnapshotRecord>();
	private readonly pendingQuestions = new Map<string, Map<string, Record<string, unknown>>>();
	/** Index of the newest record of the session's active message that carries its cumulative `message`. */
	private readonly snapshotAt = new Map<string, number>();
	private cursors = 0;

	/** Legacy views of either source not yet released: zero once every barrier ended (R3.C6.4 accounting). */
	get openCursors(): number {
		return this.cursors;
	}

	pendingQuestionCount(sessionId: string): number {
		return this.pendingQuestions.get(sessionId)?.size ?? 0;
	}

	remember(sessionId: string, value: Record<string, unknown>, placeholderLine?: PlaceholderLine): void {
		const record: LiveSnapshot = {
			kind: "record",
			value,
			placeholderLine,
			hasMessage: value.message != null,
			mayCarryMedia: carriesMedia(value),
		};
		if (value.type === "session_lifecycle") {
			this.lifecycleSnapshots.set(sessionId, record);
			return;
		}
		if (value.type === "extension_ui_request" && value.method === "question" && typeof value.id === "string") {
			const pending = this.pendingQuestions.get(sessionId) ?? new Map<string, Record<string, unknown>>();
			// Writer acceptance already detached and JSON-normalized the frame.
			pending.set(value.id, { ...value });
			this.pendingQuestions.set(sessionId, pending);
			return;
		}
		if (value.type === "question_resolved" && typeof value.id === "string") {
			this.pendingQuestions.get(sessionId)?.delete(value.id);
			return;
		}
		if (value.type === "question_updated" && typeof value.id === "string") {
			const frame = this.pendingQuestions.get(sessionId)?.get(value.id);
			if (frame) Object.assign(frame, { deadlineAtMs: value.deadlineAtMs, remainingMs: value.remainingMs });
			return;
		}
		const event = value.assistantMessageEvent as Record<string, unknown> | undefined;
		if (value.type === "message_start" || (value.type === "message_update" && event?.type === "text_start")) {
			this.sessionSnapshots.set(sessionId, [record]);
			if (record.hasMessage) this.snapshotAt.set(sessionId, 0);
			else this.snapshotAt.delete(sessionId);
		} else {
			const records = this.sessionSnapshots.get(sessionId);
			if (records) {
				const owned = record.hasMessage ? this.supersedeSnapshot(sessionId, records) : records;
				owned.push(record);
				if (record.hasMessage) this.snapshotAt.set(sessionId, owned.length - 1);
			}
		}
		if (value.type === "message_end") {
			this.sessionSnapshots.delete(sessionId);
			this.snapshotAt.delete(sessionId);
		}
	}

	/**
	 * A newer record carries the message, so the previous snapshot, when it is a compact delta, keeps only its delta.
	 * Records that carry no message (tool events) never supersede it. A frozen cursor reads the array and length it
	 * froze, so while any cursor is open the store rewrites a copy. Returns the array to append to.
	 */
	private supersedeSnapshot(sessionId: string, records: SnapshotRecord[]): SnapshotRecord[] {
		const at = this.snapshotAt.get(sessionId);
		const previous = at === undefined ? undefined : records[at];
		if (at === undefined || previous?.kind !== "record") return records;
		const superseded = supersededUpdate(previous.value);
		if (superseded === undefined) return records;
		const supersededLine = serializeJsonLine(superseded);
		const owned = this.cursors > 0 ? [...records] : records;
		owned[at] = {
			kind: "line",
			line: supersededLine,
			placeholderLine: supersededLine,
			hasMessage: false,
			mayCarryMedia: false,
		};
		if (owned !== records) this.sessionSnapshots.set(sessionId, owned);
		return owned;
	}

	forget(sessionId: string): void {
		this.pendingQuestions.delete(sessionId);
		this.sessionSnapshots.delete(sessionId);
		this.snapshotAt.delete(sessionId);
		this.lifecycleSnapshots.delete(sessionId);
	}

	/** A late peer's baseline, frozen now: the array ref and its length, the question frames at this clock. */
	freezeAttach(sessionId: string, view: FrozenAttachView): LegacyViewCursor {
		const lifecycle = this.lifecycleSnapshots.get(sessionId);
		const records = this.sessionSnapshots.get(sessionId) ?? [];
		const length = records.length;
		const head = lifecycle === undefined ? 0 : 1;
		const questions = [...(this.pendingQuestions.get(sessionId)?.values() ?? [])].map((frame) =>
			serializeJsonLine({
				...frame,
				remainingMs: typeof frame.deadlineAtMs === "number" ? Math.max(0, frame.deadlineAtMs - view.now) : 0,
			}),
		);
		const variant = (record: SnapshotRecord) =>
			view.placeholders ? snapshotPlaceholderLine(record) : snapshotText(record);
		const frames: FrozenFrames = {
			count: head + length + questions.length,
			frame: (index) => {
				if (lifecycle !== undefined && index === 0)
					return serializeJsonLine(observeLifecycleDelivery(JSON.parse(snapshotText(lifecycle))));
				const at = index - head;
				if (at < length) return variant(records[at]);
				return questions[at - length];
			},
		};
		return new FrozenFramesCursor(() => frames, this.track(view.onRelease));
	}

	/**
	 * The message slot of a resync frame, read when the cut is read: the latest retained record carrying a message.
	 * The producer may mutate its partial object after emission; the retained record, not that object, fixes it.
	 */
	latestMessage(sessionId: string): unknown {
		const record = this.sessionSnapshots.get(sessionId)?.findLast((record) => record.hasMessage);
		if (record === undefined) return null;
		const frozen: unknown = JSON.parse(snapshotText(record));
		return typeof frozen === "object" && frozen !== null && "message" in frozen ? frozen.message : null;
	}

	/** Counts a legacy view of either source open until its release runs once. */
	track = (onRelease: () => void): (() => void) => {
		this.cursors += 1;
		return () => {
			this.cursors -= 1;
			onRelease();
		};
	};
}
