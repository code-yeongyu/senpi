import type { ExtensionContext, RepeatableText } from "@code-yeongyu/senpi";
import type { EvalImageContent } from "../tool/image-resize.ts";

/** A notification's message content: plain text, or text and the cells' images in one message. */
export type EvalNotificationContent = string | ({ readonly type: "text"; readonly text: string } | EvalImageContent)[];

import type { EvalDetachedCellNotification, EvalDetachedCellNotifier } from "../tool/detached-cell-manager.ts";

const NON_INTERACTIVE_MODES = new Set(["print", "json"]);

/** Provenance marker for agent-internal detached-cell notices. */
export const EVAL_NOTIFICATION_CUSTOM_TYPE = "senpi-codemode:notification";

export type EvalNotifyMode = "wake" | "next-turn" | "off";

export interface EvalNotifierDeps {
	/** Deliver a model-visible notification without rendering synthetic user input. */
	readonly sendMessage: (
		message: {
			customType: string;
			content: EvalNotificationContent;
			display: boolean;
			details: { readonly repeatableText: readonly RepeatableText[] };
		},
		options: { triggerTurn: boolean; deliverAs: "steer" | "followUp" | "nextTurn" },
	) => void;
	readonly getContext: () => ExtensionContext | undefined;
	readonly getMode: () => EvalNotifyMode;
	/** On a hand (`pi.isLoopRemote()`), the loop that receives a notice applies the session guards, not this side. */
	readonly loopRemote?: () => boolean;
}

/** Session-scoped completion injector with the same no-spin guards as terminal notifications. */
export class EvalNotifier implements EvalDetachedCellNotifier {
	readonly #deps: EvalNotifierDeps;
	readonly #notified = new Set<string>();

	constructor(deps: EvalNotifierDeps) {
		this.#deps = deps;
	}

	/** Starts a fresh session generation without suppressing reused tool-call ids. */
	reset(): void {
		this.#notified.clear();
	}

	notify(cells: readonly EvalDetachedCellNotification[]): void {
		const mode = this.#deps.getMode();
		if (mode === "off") return;
		if (this.#deps.loopRemote?.() !== true) {
			const ctx = this.#deps.getContext();
			if (ctx === undefined || NON_INTERACTIVE_MODES.has(ctx.mode) || ctx.model === undefined) return;
		}
		const pending = cells.filter((cell) => !this.#notified.has(cell.cellId));
		if (pending.length === 0) return;
		for (const cell of pending) this.#notified.add(cell.cellId);
		// Cells a client's background stop ended wait for the next turn; one still owed a wake wakes the batch.
		this.#send(
			pending,
			pending.every((cell) => cell.nextTurn === true),
		);
	}

	/**
	 * Cells the session's last process left without an end (senpi#10052). They wake the session as a completion does; a
	 * print or JSON run reads them with its own prompt. False when nothing was sent because no model could read it yet.
	 */
	notifyLost(cells: readonly EvalDetachedCellNotification[]): boolean {
		const ctx = this.#deps.getContext();
		if (ctx?.model === undefined) return false;
		for (const cell of cells) this.#notified.add(cell.cellId);
		this.#send(cells, NON_INTERACTIVE_MODES.has(ctx.mode));
		return true;
	}

	#send(cells: readonly EvalDetachedCellNotification[], quiet: boolean): void {
		this.#deps.sendMessage(
			{
				customType: EVAL_NOTIFICATION_CUSTOM_TYPE,
				content: notificationContent(cells),
				display: false,
				details: { repeatableText: repeatableText(cells) },
			},
			quiet
				? { triggerTurn: false, deliverAs: "nextTurn" }
				: { triggerTurn: true, deliverAs: this.#deps.getMode() === "wake" ? "steer" : "followUp" },
		);
	}
}

const CELL_SEPARATOR = "\n\n";

/** Each cell's declared output, moved to where the joined message carries it. */
function repeatableText(cells: readonly EvalDetachedCellNotification[]): RepeatableText[] {
	let offset = 0;
	return cells.flatMap((cell) => {
		const moved = (cell.repeatableText ?? []).map((text) => ({ ...text, start: text.start + offset }));
		offset += cell.content.length + CELL_SEPARATOR.length;
		return moved;
	});
}

function notificationContent(cells: readonly EvalDetachedCellNotification[]): EvalNotificationContent {
	const text = cells.map((cell) => cell.content).join(CELL_SEPARATOR);
	const images = cells.flatMap((cell) => cell.images ?? []);
	return images.length === 0 ? text : [{ type: "text", text }, ...images];
}
