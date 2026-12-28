// senpi#6767: a hand's wake is parsed once at the brain boundary, and delivered through the calls a local session
// makes; a wake that would start a turn is skipped unless the session may start one (not one-shot, has a model).
import { describe, expect, it } from "vitest";
import {
	deliverHandDrop,
	deliverHandWake,
	type HandWakeDelivery,
	type HandWakeSession,
	MalformedHandWakeError,
	parseHandWake,
	scopeSessionCheck,
} from "../../src/execution/wake-delivery.ts";
import type { WakeEvent } from "../../src/execution/wake-types.ts";

const wakeOf = (source: string, payload: WakeEvent["payload"], eventId = "hand:1"): WakeEvent => ({
	eventId,
	scope: "s",
	source,
	payload,
});

type Accepted = readonly [source: string, what: string, payload: WakeEvent["payload"], expected: HandWakeDelivery];
const accepted: readonly Accepted[] = [
	[
		"message",
		"every option, details and a session",
		{
			sessionId: "loop-1",
			message: { customType: "late-work", content: "done", display: true, details: { n: 1 } },
			options: { triggerTurn: true, deliverAs: "followUp" },
		},
		{
			sessionId: "loop-1",
			kind: "message",
			message: { customType: "late-work", content: "done", display: true, details: { n: 1 } },
			options: { triggerTurn: true, deliverAs: "followUp" },
		},
	],
	[
		"message",
		"text and image content parts without options",
		{
			message: {
				customType: "late-work",
				content: [
					{ type: "text", text: "hi" },
					{ type: "image", data: "abc", mimeType: "image/png" },
				],
				display: false,
			},
		},
		{
			kind: "message",
			message: {
				customType: "late-work",
				content: [
					{ type: "text", text: "hi" },
					{ type: "image", data: "abc", mimeType: "image/png" },
				],
				display: false,
			},
		},
	],
	[
		"message",
		"one of two message options",
		{ message: { customType: "late-work", content: "done", display: false }, options: { triggerTurn: true } },
		{
			kind: "message",
			message: { customType: "late-work", content: "done", display: false },
			options: { triggerTurn: true },
		},
	],
	[
		"user_message",
		"options and a session",
		{ sessionId: "loop-1", content: "continue", options: { deliverAs: "steer", expandPromptTemplates: true } },
		{
			sessionId: "loop-1",
			kind: "user_message",
			content: "continue",
			options: { deliverAs: "steer", expandPromptTemplates: true },
		},
	],
	[
		"user_message",
		"content parts without options",
		{ content: [{ type: "text", text: "a" }] },
		{ kind: "user_message", content: [{ type: "text", text: "a" }] },
	],
	[
		"entry",
		"with data",
		{ customType: "stop-state", data: { on: true } },
		{ kind: "entry", customType: "stop-state", data: { on: true } },
	],
	["entry", "without data", { customType: "stop-state" }, { kind: "entry", customType: "stop-state" }],
	["notice", "without a type", { message: "late" }, { kind: "notice", message: "late" }],
	[
		"notice",
		"with a type and a session",
		{ sessionId: "loop-2", message: "late", type: "warning" },
		{ sessionId: "loop-2", kind: "notice", message: "late", type: "warning" },
	],
	["wake.dropped", "a drop report", { reason: "expired", count: 2 }, { kind: "dropped", reason: "expired", count: 2 }],
];

type Refused = readonly [source: string, what: string, payload: WakeEvent["payload"]];
const refused: readonly Refused[] = [
	["message", "payload", null],
	["message", "payload", "not an object"],
	["message", "payload", 5],
	["message", "payload", ["x"]],
	["notice", "sessionId", { message: "hi", sessionId: 7 }],
	["message", "message options", { message: { customType: "x", content: "x", display: true }, options: "steer" }],
	[
		"message",
		"message options",
		{ message: { customType: "x", content: "x", display: true }, options: { triggerTurn: "yes" } },
	],
	[
		"message",
		"message options",
		{ message: { customType: "x", content: "x", display: true }, options: { deliverAs: "later" } },
	],
	["message", "message", { message: null }],
	["message", "message", { message: { customType: "x", content: "x", display: "yes" } }],
	["message", "message", { message: { customType: 1, content: "x", display: true } }],
	["message", "message", { message: { customType: "x", content: 5, display: true } }],
	["message", "message", { message: { customType: "x", content: [{ type: "text" }], display: true } }],
	["message", "message", { message: { customType: "x", content: [{ text: "x" }], display: true } }],
	["message", "message", { message: { customType: "x", content: [{ type: "image", data: "abc" }], display: true } }],
	[
		"message",
		"message",
		{ message: { customType: "x", content: [{ type: "image", mimeType: "image/png" }], display: true } },
	],
	["message", "message", { message: { customType: "x", content: [null], display: true } }],
	["user_message", "user message options", { content: "x", options: { deliverAs: "nextTurn" } }],
	["user_message", "user message content", { content: 5 }],
	["user_message", "user message content", { content: [{ type: "text", text: 4 }] }],
	["entry", "entry customType", {}],
	["entry", "entry customType", { customType: 5 }],
	["notice", "notice", { type: "info" }],
	["notice", "notice type", { message: "hi", type: "bogus" }],
	["wake.dropped", "drop report", { reason: "expired" }],
	["wake.dropped", "drop report", { reason: 1, count: 1 }],
	["wake.dropped", "drop report", { reason: "expired", count: "1" }],
	["terminal", "source terminal", { message: "hi" }],
];

function refusedError(wake: WakeEvent): MalformedHandWakeError {
	try {
		parseHandWake(wake);
	} catch (error) {
		if (error instanceof MalformedHandWakeError) return error;
		throw error;
	}
	throw new Error(`expected a malformed wake error for ${wake.eventId}`);
}

describe("parsing a hand wake at the brain boundary", () => {
	it.each(accepted)("accepts a %s payload: %s", (source, _what, payload, expected) => {
		expect(parseHandWake(wakeOf(source, payload))).toStrictEqual(expected);
	});

	it.each(refused)("refuses a malformed %s payload: %s", (source, what, payload) => {
		const error = refusedError(wakeOf(source, payload, "hand:7"));
		expect(error.name).toBe("MalformedHandWakeError");
		expect(error.eventId).toBe("hand:7");
		expect(error.message).toBe(`malformed hand wake hand:7: ${what}`);
	});
});

function recordingSession(context: () => { readonly mode: string; readonly model: unknown } | undefined) {
	const calls: unknown[][] = [];
	const session: HandWakeSession = {
		sendMessage: (...args) => void calls.push(["sendMessage", ...args]),
		sendUserMessage: (...args) => void calls.push(["sendUserMessage", ...args]),
		appendEntry: (...args) => void calls.push(["appendEntry", ...args]),
		notify: (...args) => void calls.push(["notify", ...args]),
		context,
	};
	return { session, calls };
}

const lateMessage = { customType: "late-work", content: "done", display: false };
const startTurnMessage = {
	source: "message",
	payload: { message: lateMessage, options: { triggerTurn: true, deliverAs: "steer" } },
};
const followUpMessage = { source: "message", payload: { message: lateMessage, options: { deliverAs: "nextTurn" } } };
const userMessage = { source: "user_message", payload: { content: "continue", options: { deliverAs: "steer" } } };
const entry = { source: "entry", payload: { customType: "stop-state", data: { on: true } } };
const notice = { source: "notice", payload: { message: "late", type: "info" } };
const dropped = { source: "wake.dropped", payload: { reason: "expired", count: 2 } };

describe("delivering a hand wake to its loop session", () => {
	const allowed = () => ({ mode: "tui", model: {} });

	it("makes the call a local notifier makes for each wake kind", () => {
		const cases: ReadonlyArray<readonly [wake: Omit<WakeEvent, "eventId" | "scope">, calls: unknown[][]]> = [
			[startTurnMessage, [["sendMessage", lateMessage, { triggerTurn: true, deliverAs: "steer" }]]],
			[followUpMessage, [["sendMessage", lateMessage, { deliverAs: "nextTurn" }]]],
			[userMessage, [["sendUserMessage", "continue", { deliverAs: "steer" }]]],
			[entry, [["appendEntry", "stop-state", { on: true }]]],
			[notice, [["notify", "late", "info"]]],
			[dropped, [["notify", "2 late results from work on the user's machine never arrived (expired).", "warning"]]],
		];
		for (const row of cases) {
			const [wake, calls] = row;
			const { session, calls: made } = recordingSession(allowed);
			expect(deliverHandWake(wakeOf(wake.source, wake.payload), session)).toBe("delivered");
			expect(made).toStrictEqual(calls);
		}
	});

	it("delivers the one late result drop in the singular, as deliverHandDrop does", () => {
		const single = recordingSession(allowed);
		deliverHandDrop({ scope: "s", reason: "unrecorded", count: 1 }, single.session);
		expect(single.calls).toStrictEqual([
			["notify", "1 late result from work on the user's machine never arrived (unrecorded).", "warning"],
		]);
	});

	const skipsTurn = [
		["not started yet", undefined],
		["one-shot print", { mode: "print", model: {} }],
		["one-shot json", { mode: "json", model: {} }],
		["a session without a model", { mode: "tui", model: undefined }],
	] as const;

	it.each(skipsTurn)("skips what would start a turn in %s, and delivers what starts none", (_what, context) => {
		const started = recordingSession(() => context);
		expect(deliverHandWake(wakeOf(startTurnMessage.source, startTurnMessage.payload), started.session)).toBe(
			"skipped",
		);
		expect(deliverHandWake(wakeOf(userMessage.source, userMessage.payload), started.session)).toBe("skipped");
		expect(started.calls).toStrictEqual([]);

		const quiet = recordingSession(() => context);
		expect(deliverHandWake(wakeOf(followUpMessage.source, followUpMessage.payload), quiet.session)).toBe("delivered");
		expect(deliverHandWake(wakeOf(entry.source, entry.payload), quiet.session)).toBe("delivered");
		expect(deliverHandWake(wakeOf(notice.source, notice.payload), quiet.session)).toBe("delivered");
		expect(deliverHandWake(wakeOf(dropped.source, dropped.payload), quiet.session)).toBe("delivered");
		expect(quiet.calls.map((call) => call[0])).toStrictEqual(["sendMessage", "appendEntry", "notify", "notify"]);
	});

	it("starts a turn in a session with a model that is not one-shot", () => {
		const { session, calls } = recordingSession(allowed);
		expect(deliverHandWake(wakeOf(startTurnMessage.source, startTurnMessage.payload), session)).toBe("delivered");
		expect(deliverHandWake(wakeOf(userMessage.source, userMessage.payload), session)).toBe("delivered");
		expect(calls.map((call) => call[0])).toStrictEqual(["sendMessage", "sendUserMessage"]);
	});
});

describe("checking a wake's named session against its scope", () => {
	const check = scopeSessionCheck((scope) => (scope === "s" ? new Set(["mine"]) : undefined));

	it.each([
		["a wake with no session", { message: "hi" }, undefined],
		["a wake for one of the scope's sessions", { message: "hi", sessionId: "mine" }, undefined],
		["a wake for another scope's session", { message: "hi", sessionId: "other" }, "not_scope_session"],
		["a wake with a malformed session id", { message: "hi", sessionId: 7 }, "not_scope_session"],
	])("%s is %s", (_what, payload, expected) => {
		expect(check(wakeOf("notice", payload))).toBe(expected);
	});

	it("refuses unknown_scope while the scope's sessions are not known yet", () => {
		const unknown = scopeSessionCheck(() => undefined);
		const wake = {
			eventId: "hand:8",
			scope: "elsewhere",
			source: "notice",
			payload: { message: "hi", sessionId: "mine" },
		};
		expect(unknown(wake)).toBe("unknown_scope");
	});
});
