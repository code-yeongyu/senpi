import type { LoaderIndicatorOptions } from "@earendil-works/pi-tui";
import {
	formatToolHookStatusMessageFrame,
	formatWorkingStatusMessageFrame,
	type ToolHookStatusHookName,
	type WorkingStatusMessageFrameStyle,
} from "./working-status.ts";

const PRESENTATION_INTERVAL_MS = 80;

/** Content changes at the session cadence; only the label's colors are animated between those updates. */
export function workingStatusAnimation(
	getElapsedSeconds: () => number,
	interruptKey: string,
	frameStyle: () => WorkingStatusMessageFrameStyle,
	contentIntervalMs: number,
): Pick<
	LoaderIndicatorOptions,
	"messageFormatter" | "messageIntervalMs" | "presentationFormatter" | "presentationIntervalMs"
> {
	let elapsedSeconds = 0;
	return {
		messageIntervalMs: contentIntervalMs,
		messageFormatter: (message) => {
			elapsedSeconds = getElapsedSeconds();
			return message;
		},
		presentationIntervalMs: Math.min(PRESENTATION_INTERVAL_MS, contentIntervalMs),
		presentationFormatter: (message, elapsedMs) =>
			formatWorkingStatusMessageFrame(message, elapsedSeconds, interruptKey, elapsedMs, frameStyle()),
	};
}

/** Freeze hook details/elapsed text at the content tick while its label's highlight keeps moving. */
export function hookStatusAnimation(
	hookName: ToolHookStatusHookName,
	statusMessage: string,
	startedAt: number,
	frameStyle: () => WorkingStatusMessageFrameStyle,
): () => string {
	const elapsedMs = (): number => Math.max(0, Date.now() - startedAt);
	const elapsedSeconds = Math.floor(elapsedMs() / 1000);
	return () => formatToolHookStatusMessageFrame(hookName, statusMessage, elapsedSeconds, elapsedMs(), frameStyle());
}
