import type { RepeatableText } from "@code-yeongyu/senpi";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	EVAL_NOTIFICATION_CUSTOM_TYPE,
	type EvalNotificationContent,
	EvalNotifier,
} from "../src/extension/eval-notifier.ts";
import { EvalDetachedCellManager, type EvalDetachedCellSnapshot } from "../src/tool/detached-cell-manager.ts";
import { buildDetachedCellNotification } from "../src/tool/detached-cell-notification.ts";
import { createDetachedControlResult } from "../src/tool/detached-eval-result.ts";
import { FakeKernel, fakeExtensionContext } from "./eval/fakes.ts";

interface RecordedMessage {
	readonly customType: string;
	readonly content: EvalNotificationContent;
	readonly display: boolean;
	readonly details: { readonly repeatableText: readonly RepeatableText[] };
	readonly deliverAs?: string;
	readonly triggerTurn?: boolean;
}

afterEach(() => {
	vi.useRealTimers();
});

describe("EvalNotifier", () => {
	it("delivers detached-cell notices as non-displayed custom messages, never as synthetic user input", () => {
		const delivered: RecordedMessage[] = [];
		const notifier = new EvalNotifier({
			sendMessage: (message, options) => delivered.push({ ...message, ...options }),
			getContext: () => ({ ...fakeExtensionContext(), mode: "tui", model: fakeModel() }),
			getMode: () => "wake",
		});

		notifier.notify([
			{
				cellId: "leaky-cell",
				content: "<system-reminder>Detached eval cell leaky-cell (js) cancelled.</system-reminder>",
			},
		]);

		expect(delivered).toHaveLength(1);
		// The composer renders the user-input steering queue. An agent-internal
		// notice must carry provenance and stay undisplayed so it cannot be
		// painted as the user's own queued message.
		expect(delivered[0]?.customType).toBe(EVAL_NOTIFICATION_CUSTOM_TYPE);
		expect(delivered[0]?.display).toBe(false);
		expect(delivered[0]?.content).toContain("leaky-cell");
	});

	it("on a hand, sends without a session context: the loop that receives the notice applies the session guards", () => {
		const sent = (loopRemote: boolean) => {
			const delivered: RecordedMessage[] = [];
			new EvalNotifier({
				sendMessage: (message, options) => delivered.push({ ...message, ...options }),
				getContext: () => undefined,
				getMode: () => "wake",
				loopRemote: () => loopRemote,
			}).notify([{ cellId: "hand-cell", content: "done on the hand" }]);
			return delivered.map((message) => [message.content, message.triggerTurn, message.deliverAs]);
		};

		expect(sent(true)).toEqual([["done on the hand", true, "steer"]]);
		expect(sent(false)).toEqual([]);
	});

	it("declares each cell's output in a joined notice under the source a peek of that cell declares", () => {
		const delivered: RecordedMessage[] = [];
		const notifier = new EvalNotifier({
			sendMessage: (message, options) => delivered.push({ ...message, ...options }),
			getContext: () => ({ ...fakeExtensionContext(), mode: "tui", model: fakeModel() }),
			getMode: () => "wake",
		});
		const cells = [finishedCell("first", "output of the first"), finishedCell("second", "output of the second")];

		notifier.notify(cells.map(buildDetachedCellNotification));

		const content = delivered[0]?.content;
		const declared = ["eval cell first", "eval cell second"].map((source, index) => [
			source,
			`output of the ${index === 0 ? "first" : "second"}`,
		]);
		expect(declaredStretches(content, delivered[0]?.details.repeatableText)).toEqual(declared);
		const peeks = cells.map(createDetachedControlResult).flatMap((peek) => {
			const part = peek.content[0];
			return declaredStretches(part?.type === "text" ? part.text : undefined, peek.details.repeatableText);
		});
		expect(peeks).toEqual(declared);
	});

	it("scopes once-per-cell delivery to one session generation", () => {
		const messages: EvalNotificationContent[] = [];
		const notifier = new EvalNotifier({
			sendMessage: (message) => messages.push(message.content),
			getContext: () => ({ ...fakeExtensionContext(), mode: "tui", model: fakeModel() }),
			getMode: () => "wake",
		});

		notifier.notify([{ cellId: "reused-cell", content: "first session" }]);
		notifier.notify([{ cellId: "reused-cell", content: "duplicate in first session" }]);
		notifier.reset();
		notifier.notify([{ cellId: "reused-cell", content: "second session" }]);

		expect(messages).toEqual(["first session", "second session"]);
	});

	it("wakes the main agent when a detached cell is killed by the hard limit", async () => {
		vi.useFakeTimers();
		const delivered: RecordedMessage[] = [];
		const notifier = new EvalNotifier({
			sendMessage: (message, options) => delivered.push({ ...message, ...options }),
			getContext: () => ({ ...fakeExtensionContext(), mode: "tui", model: fakeModel() }),
			getMode: () => "wake",
		});
		const manager = new EvalDetachedCellManager({ hardLimitSeconds: 2, notifier });
		const cell = manager.create("killed-cell", { language: "js", code: "await forever", summary: "runaway" });
		manager.bindKernel(cell, new FakeKernel([]), () => ({
			content: [{ type: "text", text: "partial" }],
			details: { language: "js", languages: ["js"], durationMs: 0, toolCalls: [], truncated: false },
		}));
		manager.markRunning(cell);
		manager.detach(cell);

		await vi.advanceTimersByTimeAsync(2_000);
		await manager.flushNotifications();

		expect(delivered).toHaveLength(1);
		expect(delivered[0]?.deliverAs).toBe("steer");
		expect(delivered[0]?.display).toBe(false);
		expect(delivered[0]?.content).toContain("killed-cell");
		expect(delivered[0]?.content).toContain("2s hard limit");
	});
});

function finishedCell(cellId: string, output: string): EvalDetachedCellSnapshot {
	return {
		cellId,
		language: "js",
		startedAtMs: 0,
		state: "completed",
		outputTail: "",
		stateRetained: true,
		result: {
			content: [{ type: "text", text: output }],
			details: { language: "js", durationMs: 0, toolCalls: [], truncated: false },
		},
	};
}

function declaredStretches(
	content: EvalNotificationContent | undefined,
	declared: readonly RepeatableText[] | undefined,
): string[][] {
	if (typeof content !== "string") return [];
	return (declared ?? []).map(({ source, start, length }) => [source, content.slice(start, start + length)]);
}

function fakeModel(): Model<Api> {
	return {
		id: "test",
		name: "test",
		api: "fake-api",
		provider: "fake",
		baseUrl: "https://fake.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_000,
		maxTokens: 100,
	};
}
