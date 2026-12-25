import { mixColors, Text, type TUI } from "@earendil-works/pi-tui";
import {
	partialStrikethrough,
	strikeRevealCount,
	TODO_STRIKE_FRAME_INTERVAL_MS,
	TODO_STRIKE_TOTAL_FRAMES,
} from "../../../../modes/interactive/components/todo-strike.ts";
import type { Theme, ThemeColor } from "../../../../modes/interactive/theme/theme.ts";
import { sanitizeTodoText } from "./todo-format.ts";
import type { TodoCompletionTransition, TodoItem, TodoStatus } from "./todo-types.ts";
import type { TodoWidgetModel } from "./todo-widget.ts";

/** Each status as a word of one width, so it reads the same in every font. */
const BADGES: Readonly<Record<TodoStatus, { readonly word: string; readonly color: ThemeColor }>> = {
	completed: { word: "done", color: "success" },
	in_progress: { word: "now ", color: "accent" },
	pending: { word: "todo", color: "muted" },
	abandoned: { word: "drop", color: "warning" },
};
const BADGE_TINT = 0.2;
/** How far a badge's word leans to the text color: the pure status color is too faint on its own tint. */
const BADGE_WORD_CONTRAST = 0.5;

function formatBadge(status: TodoStatus, theme: Theme): string {
	const { word, color } = BADGES[status];
	return theme.style(` ${word} `, {
		fg: mixColors(theme.colors[color], theme.colors.text, BADGE_WORD_CONTRAST, "srgb"),
		bg: mixColors(theme.colors.selectedBg, theme.colors[color], BADGE_TINT, "srgb"),
		bold: status === "in_progress",
	});
}

function formatTitle(model: TodoWidgetModel, theme: Theme): string {
	const paused = model.paused ? theme.fg("warning", " paused") : "";
	const progress = theme.fg("text", `${model.closed}/${model.total}`);
	const phase = theme.fg("muted", sanitizeTodoText(model.phaseName));
	return `${theme.bold(theme.fg("text", "Todo"))}${paused} ${progress}${theme.fg("dim", " · ")}${phase}`;
}

function formatTask(
	task: TodoItem,
	theme: Theme,
	completionKeys: ReadonlySet<string>,
	frame: number | undefined,
): string {
	const badge = formatBadge(task.status, theme);
	const text = sanitizeTodoText(task.content);
	switch (task.status) {
		case "completed": {
			const reveal = completionKeys.has(task.content) ? strikeRevealCount(text, frame) : undefined;
			const struck =
				reveal === undefined
					? theme.strikethrough(text)
					: partialStrikethrough(text, reveal, (part) => theme.strikethrough(part));
			return `${badge} ${theme.fg("dim", struck)}`;
		}
		case "in_progress":
			return `${badge} ${theme.fg("accent", theme.bold(text))}`;
		case "abandoned":
			return `${badge} ${theme.fg("dim", text)}`;
		case "pending":
			return `${badge} ${text}`;
	}
}

function getAnimatedCompletionKeys(
	model: TodoWidgetModel,
	completedTasks: readonly TodoCompletionTransition[],
): ReadonlySet<string> {
	const visibleCompletedTasks = new Set<string>();
	for (const task of model.tasks) {
		if (task.status === "completed") visibleCompletedTasks.add(task.content);
	}
	return new Set(
		completedTasks
			.filter((transition) => transition.phase === model.phaseName && visibleCompletedTasks.has(transition.content))
			.map((transition) => transition.content),
	);
}

export class TodoWidgetComponent extends Text {
	private readonly tui: TUI;
	private readonly theme: Theme;
	private readonly model: TodoWidgetModel;
	private readonly completionKeys: ReadonlySet<string>;
	private frame: number | undefined;
	private intervalId: NodeJS.Timeout | undefined;

	constructor(tui: TUI, theme: Theme, model: TodoWidgetModel, completedTasks: readonly TodoCompletionTransition[]) {
		super("", 1, 0);
		this.tui = tui;
		this.theme = theme;
		this.model = model;
		this.completionKeys = getAnimatedCompletionKeys(model, completedTasks);
		this.frame = this.completionKeys.size > 0 ? 0 : undefined;
		this.updateDisplay();
		if (this.frame !== undefined) this.startAnimation();
	}

	dispose(): void {
		this.stopAnimation();
	}

	private startAnimation(): void {
		const handle = setInterval(() => this.tick(), TODO_STRIKE_FRAME_INTERVAL_MS);
		handle.unref();
		this.intervalId = handle;
	}

	private stopAnimation(): void {
		if (this.intervalId === undefined) return;
		clearInterval(this.intervalId);
		this.intervalId = undefined;
	}

	private tick(): void {
		if (this.frame === undefined) return;
		const nextFrame = this.frame + 1;
		if (nextFrame >= TODO_STRIKE_TOTAL_FRAMES) {
			this.frame = undefined;
			this.stopAnimation();
		} else {
			this.frame = nextFrame;
		}
		this.updateDisplay();
		this.tui.requestRender();
	}

	private updateDisplay(): void {
		this.setText(
			[
				formatTitle(this.model, this.theme),
				...this.model.tasks.map((task) => formatTask(task, this.theme, this.completionKeys, this.frame)),
			].join("\n"),
		);
	}
}
