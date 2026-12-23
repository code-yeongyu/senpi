import {
	type Component,
	mixColors,
	stripTerminalSequences,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { gaugeRatio } from "../../../utils/gauge.ts";
import { LIFECYCLE_STATUS_KEY } from "../lifecycle-status.ts";
import { PAUSE_STATUS_KEY } from "../pause-footer.ts";
import { type ThemeColor, theme } from "../theme/theme.ts";
import { paintGauge } from "./gauge.ts";

export const ULTRAWORKING_STATUS_KEY = "ulw-loop";

/**
 * Status keys that say what the session is doing or waiting for, in display order. They are drawn like the working
 * indicator, in the border above the prompt; every other status (badges, counters) stays in the footer.
 */
const ACTIVITY_STATUS_KEYS = [
	ULTRAWORKING_STATUS_KEY,
	"goal",
	"goal-wait",
	"goal-wake",
	PAUSE_STATUS_KEY,
	"fallback",
	"loop",
	LIFECYCLE_STATUS_KEY,
] as const;

/** Parts of a `waiting_human` text that say why it waits or stopped; the others only name background work. */
const HUMAN_REASON =
	/^(?:question|approval|goal_blocked|goal_paused|stalled|interrupted_run|deadline|goal_guard|todo_guard|aborted|no_wake)(?:: |$)/;
/** Reasons the goal status already shows. */
const GOAL_REASON = /^(?:question|goal_blocked|goal_paused|goal_guard: .+)$/;

const LIFECYCLE_LABELS: Readonly<Record<string, string>> = {
	waiting_children: "Waiting for subagents",
	waiting_background: "Waiting for background work",
	waiting_human: "Waiting for you",
};

/** Waits the goal countdown stands for: it counts the work that has no line of its own on screen. */
const COUNTED_WAIT = /^waiting_(?:background|children)\b/;

/** Background sources the footer's `watching` status or the goal countdown already shows. */
const SHOWN_BACKGROUND = /^(?:terminal-monitors|goal-monitor)$/;

const PURSUING_GOAL = /^(Pursuing goal)(?: \((.+)\))?$/;
const GOAL_GRADIENT_COLUMNS = 26;

const LEADING_GLYPHS = /^(?:[^\p{L}\p{N}\s]+\s+)+/u;
const LABEL_END = / \(|: | \u00b7 | - /;
const PART_GAP = "  ";
/** A status cut shorter than this says nothing, so it is dropped instead. */
const MIN_CUT_COLUMNS = 12;

export function isActivityStatus(key: string): boolean {
	return (ACTIVITY_STATUS_KEYS as readonly string[]).includes(key);
}

/** `waiting: <sources>` only lists the monitors, tasks and goal that have their own statuses, so it is never drawn. */
export function isRedundantStatus(key: string): boolean {
	return key === "todo-waiting";
}

function waitsOnlyFor(text: string, reason: RegExp): boolean {
	const [state, ...parts] = text.split(" \u00b7 ");
	const reasons = parts.filter((part) => HUMAN_REASON.test(part));
	return state === "waiting_human" && reasons.length > 0 && reasons.every((part) => reason.test(part));
}

/** Lifecycle states that only repeat what another activity status already says. */
function isCoveredLifecycle(text: string): boolean {
	return text === "paused" || text === "waiting_human" || waitsOnlyFor(text, GOAL_REASON);
}

/**
 * Nothing to report. A finished session is simply idle. The lifecycle also reports a question after a run that asked
 * one earlier or ended its reply with one; a question that is still open has its own dialog or widget on screen.
 */
function isQuietLifecycle(text: string): boolean {
	if (/^done\b/.test(text) || waitsOnlyFor(text, /^question$/)) return true;
	if (!text.startsWith("waiting_background \u00b7 ")) return false;
	const sources = Array.from(text.matchAll(/ \u00b7 ([\w-]+): /g), (match) => match[1] ?? "");
	return sources.length > 0 && sources.every((source) => SHOWN_BACKGROUND.test(source));
}

function lifecycleText(text: string): string {
	const state = text.split(" \u00b7 ", 1)[0] ?? text;
	return (LIFECYCLE_LABELS[state] ?? state) + text.slice(state.length);
}

function activityColor(label: string, text: string): ThemeColor {
	if (text.includes("\u00b7 Goal achieved")) return "success";
	if (/blocked|failed/i.test(label)) return "error";
	if (/paused|interrupted|waiting|held|stopped|fallback|cancelled|unavailable/i.test(label)) return "warning";
	return "accent";
}

function renderElapsed(elapsed: string | undefined): string {
	return elapsed === undefined ? "" : theme.fg("dim", " \u00b7 ") + theme.fg("text", elapsed);
}

/** The goal being pursued, in a still gradient of theme colors. */
function renderPursuingGoal(label: string, elapsed: string | undefined): string {
	const { accent, customMessageLabel, mdLink } = theme.colors;
	const stops = [accent, customMessageLabel, mdLink] as const;
	const painted = Array.from(`\u25c6 ${label}`, (char, column) => {
		if (char === " ") return char;
		const position = ((column / GOAL_GRADIENT_COLUMNS) % 1) * stops.length;
		const index = Math.floor(position);
		const from = stops[index] ?? accent;
		const to = stops[index + 1] ?? accent;
		return theme.style(char, { fg: mixColors(from, to, position - index, "srgb"), bold: true });
	}).join("");
	return painted + renderElapsed(elapsed);
}

function renderActivityStatus(text: string, styleLabel: (label: string) => string): string {
	const plain = stripTerminalSequences(text).replace(/\s+/g, " ").trim();
	const pursuing = PURSUING_GOAL.exec(plain);
	if (pursuing?.[1]) return renderPursuingGoal(pursuing[1], pursuing[2]);
	const glyphs = LEADING_GLYPHS.exec(plain)?.[0] ?? "";
	const body = plain.slice(glyphs.length);
	const labelEnd = body.search(LABEL_END);
	const rawLabel = labelEnd === -1 ? body : body.slice(0, labelEnd);
	const label = rawLabel.charAt(0).toUpperCase() + rawLabel.slice(1);
	const color = activityColor(label, body);
	const marker = glyphs.trim() || "\u2022";
	const detail = body.slice(rawLabel.length);
	const ratio = gaugeRatio(marker);
	if (ratio !== undefined) {
		const parts = [{ text: ` ${label}`, bold: true }, { text: `${detail} ` }];
		return paintGauge(parts, ratio, color === "accent" ? "success" : color);
	}
	return `${theme.fg(color, marker)} ${styleLabel(label)}${theme.fg("dim", detail)}`;
}

/**
 * The activity statuses to draw, first the ones that matter most. `indicatorActive` tells whether a working, retry or
 * compaction indicator is drawn beside them; the lifecycle state would only repeat it.
 * Ultraworking always pursues a goal, so it takes the goal's elapsed time instead of standing beside it.
 */
export function renderActivityStatuses(
	statuses: ReadonlyMap<string, string>,
	indicatorActive: boolean,
	styleLabel: (label: string) => string,
	styleUltraworking: (label: string) => string,
): string[] {
	const parts: string[] = [];
	const pursuing = PURSUING_GOAL.exec(statuses.get("goal") ?? "");
	for (const key of ACTIVITY_STATUS_KEYS) {
		const text = statuses.get(key);
		if (!text) continue;
		if (key === ULTRAWORKING_STATUS_KEY)
			parts.push(renderActivityStatus(text, styleUltraworking) + renderElapsed(pursuing?.[2]));
		else if (key === "goal" && pursuing && statuses.get(ULTRAWORKING_STATUS_KEY)) continue;
		else if (key !== LIFECYCLE_STATUS_KEY) parts.push(renderActivityStatus(text, styleLabel));
		else if (statuses.get("goal-wait") && COUNTED_WAIT.test(text)) continue;
		else if (!indicatorActive && !isQuietLifecycle(text) && !(parts.length > 0 && isCoveredLifecycle(text)))
			parts.push(renderActivityStatus(lifecycleText(text), styleLabel));
	}
	return parts;
}

/** Joins the parts that fit `width`; the first one that does not is cut, and the rest are left out. */
export function joinBorderStatus(width: number, parts: readonly string[]): string {
	let line = "";
	for (const part of parts) {
		const gap = line === "" ? "" : PART_GAP;
		const room = width - visibleWidth(line) - gap.length;
		const fits = visibleWidth(part) <= room;
		if (!fits && room < (line === "" ? 1 : MIN_CUT_COLUMNS)) break;
		line += gap + truncateToWidth(part, room, theme.fg("dim", "\u2026"));
		if (!fits) break;
	}
	return line;
}

/** A rule with `status` in its middle. `start` replaces the first columns of the rule, e.g. a scroll label. */
export function centerInBorder(width: number, status: string, color: (text: string) => string, start = ""): string {
	const rule = Math.max(0, width - visibleWidth(status) - 2);
	const left = Math.floor(rule / 2);
	const lead = start + "\u2500".repeat(Math.max(0, left - visibleWidth(start)));
	return `${color(`${lead} `)}${status}${color(` ${"\u2500".repeat(rule - left)}`)}`;
}

/** The top border of a dialog that takes the prompt's place, so the status stays where the prompt showed it. */
export class StatusBorder implements Component {
	private readonly status: (width: number) => string;

	constructor(status: (width: number) => string) {
		this.status = status;
	}

	invalidate(): void {
		// Nothing is cached: the status changes with every frame.
	}

	render(width: number): string[] {
		const color = (text: string): string => theme.fg("border", text);
		const status = width > 6 ? this.status(width - 6) : "";
		return [status === "" ? color("\u2500".repeat(Math.max(1, width))) : centerInBorder(width, status, color)];
	}
}
