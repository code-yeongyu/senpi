import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI, ExtensionError } from "../../../src/core/extensions/index.ts";
import type { BoundaryContextPreview, TurnEndEvent } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, type Harness } from "../harness.ts";

type TurnEndHandler = (event: TurnEndEvent, pi: ExtensionAPI) => unknown;

function onTurnEnd(handler: TurnEndHandler): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.on("turn_end", (event) => handler(event, pi) as undefined);
	};
}

function texts(messages: readonly AgentMessage[]): string {
	return JSON.stringify(
		messages.map((message) =>
			"content" in message ? message.content : "summary" in message ? message.summary : undefined,
		),
	);
}

function deepFreeze(value: unknown, seen = new Set<object>()): void {
	if (typeof value !== "object" || value === null || seen.has(value)) return;
	seen.add(value);
	Object.freeze(value);
	for (const nested of Object.values(value)) deepFreeze(nested, seen);
}

// senpi#9575: a boundary projected the session again after every handler, reading each paged-out body every time.
describe("a boundary reads the session once for all of its handlers", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	async function harnessWith(handlers: TurnEndHandler[], options: Parameters<typeof createHarness>[0] = {}) {
		const harness = await createHarness({
			...options,
			extensionFactories: [...(options.extensionFactories ?? []), ...handlers.map(onTurnEnd)],
		});
		harnesses.push(harness);
		const errors: ExtensionError[] = [];
		await harness.session.bindExtensions({});
		harness.getExtensionRunner().onError((error) => errors.push(error));
		return { harness, errors };
	}

	it("does not read the session again after a handler that changed nothing", async () => {
		// Given three turn_end handlers that only observe
		const readsSeen: number[] = [];
		const reads = { count: () => 0 };
		const observe: TurnEndHandler = () => {
			readsSeen.push(reads.count());
		};
		const { harness } = await harnessWith([observe, observe, observe]);
		const projections = vi.spyOn(harness.sessionManager, "buildSessionProjection");
		reads.count = () => projections.mock.calls.length;
		harness.setResponses([fauxAssistantMessage("done")]);

		// When one turn ends
		await harness.session.prompt("go");

		// Then every handler ran after the same single read of the session's bodies
		expect(readsSeen).toHaveLength(3);
		expect(new Set(readsSeen).size).toBe(1);
	});

	it("hands every handler its own context frame", async () => {
		// Given a first handler that edits the arrays and fields of the context it was given
		const frames: BoundaryContextPreview[] = [];
		const firstEntries: unknown[] = [];
		const junk: AgentMessage = { role: "user", content: "junk", timestamp: 0 };
		const { harness } = await harnessWith([
			(event) => {
				frames.push(event.context);
				firstEntries.push(...event.context.contextEntries);
				event.context.contextMessages.push(junk);
				event.context.llmMessages.length = 0;
				event.context.contextEntries.length = 0;
				event.context.pendingMessages.push(junk);
				event.context.canContinue = !event.context.canContinue;
			},
			(event) => {
				frames.push(event.context);
			},
		]);
		harness.setResponses([fauxAssistantMessage("done")]);

		// When one turn ends
		await harness.session.prompt("go");

		// Then the second handler got a frame of its own, untouched by those edits
		const [first, second] = frames;
		if (!first || !second) throw new Error("both handlers must run");
		expect(second).not.toBe(first);
		expect(second.contextMessages).not.toContain(junk);
		expect(second.pendingMessages).not.toContain(junk);
		expect(texts(second.contextMessages)).toContain("go");
		expect(second.llmMessages.length).toBeGreaterThan(0);
		expect(second.contextEntries).toHaveLength(firstEntries.length);
		expect(second.contextEntries.some((entry) => firstEntries.includes(entry))).toBe(false);
		expect(second.canContinue).toBe(!first.canContinue);
	});

	it("projects the entries a handler proposes for the next handler", async () => {
		// Given a first handler that returns a draft
		let seenByNext = "";
		let handled = false;
		const { harness } = await harnessWith([
			() => {
				if (handled) return;
				handled = true;
				return {
					entries: [
						{ type: "custom_message", customType: "note", content: "drafted at the boundary", display: false },
					],
				};
			},
			(event) => {
				seenByNext ||= texts(event.context.contextMessages);
			},
		]);
		harness.setResponses([fauxAssistantMessage("done")]);

		// When one turn ends
		await harness.session.prompt("go");

		// Then the next handler's context is the preview with that draft
		expect(seenByNext).toContain("drafted at the boundary");
	});

	it("reads the session again when it changed between two handlers", async () => {
		// Given a first handler during which the session gains an entry
		let seenByNext = "";
		const state: { harness?: Harness } = {};
		const { harness } = await harnessWith([
			() => {
				state.harness?.sessionManager.appendCustomMessageEntry("note", "appended during the boundary", false);
			},
			(event) => {
				seenByNext = texts(event.context.contextMessages);
			},
		]);
		state.harness = harness;
		harness.setResponses([fauxAssistantMessage("done")]);

		// When one turn ends
		await harness.session.prompt("go");

		// Then the next handler sees the session as it is now
		expect(seenByNext).toContain("appended during the boundary");
	});

	it("gives handlers of a reopened session the context a fresh read gives", async () => {
		// Given a session with an earlier turn, saved and opened again
		const saved = await createHarness({ persistSession: true });
		saved.setResponses([fauxAssistantMessage("earlier answer")]);
		await saved.session.prompt("earlier prompt");
		const file = saved.sessionManager.getSessionFile();
		if (!file) throw new Error("expected a persisted session");
		saved.cleanup();
		const seen: string[] = [];
		const state: { harness?: Harness } = {};
		const record: TurnEndHandler = (event) => {
			seen.push(texts(event.context.contextMessages));
		};
		const { harness, errors } = await harnessWith([record, record], { sessionManager: SessionManager.open(file) });
		state.harness = harness;
		harness.setResponses([fauxAssistantMessage("later answer")]);

		// When a turn ends in the reopened session
		await harness.session.prompt("later prompt");

		// Then both handlers saw what the session holds, earlier turn included
		const fresh = texts((await harness.sessionManager.buildSessionProjection()).messages);
		expect(errors).toEqual([]);
		expect(seen).toEqual([fresh, fresh]);
		expect(fresh).toContain("earlier prompt");
		expect(fresh).toContain("later answer");
	});

	it("gives handlers of the first turn after a compaction the context a fresh read gives", async () => {
		// Given a session that was compacted after two turns
		const seen: string[] = [];
		let compacted = false;
		const record: TurnEndHandler = (event) => {
			if (compacted) seen.push(texts(event.context.contextMessages));
		};
		const { harness, errors } = await harnessWith([record, record], {
			settings: { compaction: { keepRecentTokens: 1 } },
			extensionFactories: [
				(pi: ExtensionAPI) => {
					pi.on("session_before_compact", async (event) => ({
						compaction: {
							summary: "summary of the earlier turns",
							firstKeptEntryId: event.preparation.firstKeptEntryId,
							tokensBefore: event.preparation.tokensBefore,
						},
					}));
				},
			],
		});
		harness.setResponses([
			fauxAssistantMessage("first answer"),
			fauxAssistantMessage("second answer"),
			fauxAssistantMessage("answer after the compaction"),
		]);
		await harness.session.prompt("one");
		await harness.session.prompt("two");
		await harness.session.compact();
		compacted = true;

		// When the next turn ends
		await harness.session.prompt("three");

		// Then both handlers saw the compacted session
		const fresh = texts((await harness.sessionManager.buildSessionProjection()).messages);
		expect(errors).toEqual([]);
		expect(seen).toEqual([fresh, fresh]);
		expect(fresh).toContain("summary of the earlier turns");
		expect(fresh).toContain("answer after the compaction");
	});

	it("lets a later handler run on bodies an earlier handler froze", async () => {
		// Given a first handler that deep-freezes the messages and entries the frames share
		let later: BoundaryContextPreview | undefined;
		const { harness, errors } = await harnessWith([
			(event) => {
				deepFreeze(event.context.contextMessages);
				deepFreeze(event.context.llmMessages);
				deepFreeze(event.context.contextEntries);
			},
			(event) => {
				later = event.context;
				event.context.contextMessages.push({ role: "user", content: "own frame", timestamp: 0 });
			},
		]);
		harness.setResponses([fauxAssistantMessage("done")]);

		// When one turn ends
		await harness.session.prompt("go");

		// Then the later handler still owns its frame, and the bodies it reads are the frozen, shared ones
		expect(errors).toEqual([]);
		expect(later?.contextMessages.some((message) => Object.isFrozen(message))).toBe(true);
		expect(texts(later?.contextMessages ?? [])).toContain("own frame");
	});
});
