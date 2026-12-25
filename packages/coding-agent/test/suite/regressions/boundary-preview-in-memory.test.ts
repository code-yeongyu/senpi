import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/index.ts";
import type { BoundaryContextPreview, SessionBoundaryDraft, TurnEndEvent } from "../../../src/core/extensions/types.ts";
import { SessionPageReader } from "../../../src/core/session-page-reader.ts";
import { SessionManager, type SessionProjection } from "../../../src/core/session-manager.ts";
import { createHarness, type Harness } from "../harness.ts";

type TurnEndHandler = (event: TurnEndEvent, pi: ExtensionAPI) => unknown;

function onTurnEnd(handler: TurnEndHandler): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.on("turn_end", (event) => handler(event, pi) as undefined);
	};
}

function texts(messages: readonly unknown[]): string {
	return JSON.stringify(messages);
}

function comparable(value: unknown): unknown {
	return JSON.parse(
		JSON.stringify(value, (key, item) =>
			key === "__piSessionContextEntryId" || key === "timestamp" ? undefined : item,
		),
	);
}

function shape(projection: SessionProjection): unknown {
	return {
		thinkingLevel: projection.thinkingLevel,
		model: projection.model,
		messages: comparable(projection.messages),
		entries: projection.entries.map((entry) => ({
			type: entry.sourceEntry.type,
			messages: comparable(entry.messages),
		})),
	};
}

function inMemoryPreview(
	session: Harness["session"],
	drafts: readonly SessionBoundaryDraft[],
): SessionProjection | undefined {
	return (
		session as unknown as {
			_previewProjectionInMemory(drafts: readonly SessionBoundaryDraft[]): SessionProjection | undefined;
		}
	)._previewProjectionInMemory(drafts);
}

async function materialisedPreview(
	manager: SessionManager,
	drafts: readonly SessionBoundaryDraft[],
): Promise<SessionProjection> {
	const header = manager.getHeader();
	if (!header) throw new Error("expected a header");
	const preview = SessionManager.inMemory(manager.getCwd(), undefined, [header, ...(await manager.getBranch())]);
	for (const draft of drafts) {
		if (draft.type === "custom") preview.appendCustomEntry(draft.customType, draft.data);
		else if (draft.type === "custom_message")
			preview.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
		else if (draft.type === "context_edit") preview.appendContextEdit(draft.targetId, draft.replacement);
		else throw new Error("compaction drafts are compared by the boundary harness");
	}
	return preview.buildSessionProjection();
}

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		return state / 0x1_0000_0000;
	};
}

describe("a boundary preview is projected in memory from the branch structure", () => {
	const harnesses: Harness[] = [];
	const dirs: string[] = [];

	afterEach(() => {
		vi.restoreAllMocks();
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		let dir = dirs.pop();
		while (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
			dir = dirs.pop();
		}
	});

	async function harnessWith(handlers: TurnEndHandler[], options: Parameters<typeof createHarness>[0] = {}) {
		const harness = await createHarness({
			...options,
			extensionFactories: [...(options.extensionFactories ?? []), ...handlers.map(onTurnEnd)],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return harness;
	}

	it("reads no entry line for a boundary with and without a draft", async () => {
		const saved = await createHarness({ persistSession: true });
		harnesses.push(saved);
		saved.setResponses([fauxAssistantMessage("earlier answer")]);
		await saved.session.prompt("earlier prompt");
		const file = saved.sessionManager.getSessionFile();
		if (!file) throw new Error("expected a persisted session");
		saved.cleanup();
		harnesses.pop();

		const frames: BoundaryContextPreview[] = [];
		let drafted = false;
		const handler: TurnEndHandler = (event) => {
			frames.push(event.context);
			if (drafted) return;
			drafted = true;
			return {
				entries: [
					{ type: "custom_message", customType: "note", content: "drafted at the boundary", display: false },
				],
			};
		};
		const harness = await harnessWith([handler, handler], {
			sessionManager: SessionManager.open(file),
			restoreSessionContext: true,
		});
		harness.setResponses([fauxAssistantMessage("later answer")]);
		const reads = vi.spyOn(SessionPageReader.prototype, "readLines");

		await harness.session.prompt("later prompt");

		expect(reads).not.toHaveBeenCalled();
		expect(frames).toHaveLength(2);
		expect(texts(frames.map((frame) => frame.contextMessages))).toContain("earlier prompt");
		expect(texts([frames[1]?.contextMessages ?? []])).toContain("drafted at the boundary");
	});

	it("matches the materialised preview over seeded random histories and drafts", async () => {
		const random = seeded(0x1798);
		const pick = <T>(items: readonly T[]): T => {
			const item = items[Math.floor(random() * items.length)];
			if (item === undefined) throw new Error("expected a draft target");
			return item;
		};
		const draftsFor = (manager: SessionManager): SessionBoundaryDraft[] => {
			const editable = manager
				.getBranchStructure()
				.filter(
					(entry) =>
						entry.type === "message" &&
						(entry.message.role === "user" ||
							entry.message.role === "assistant" ||
							entry.message.role === "toolResult"),
				);
			const drafts: SessionBoundaryDraft[] = [
				{ type: "custom", customType: "omo-test:note", data: { n: 1 } },
				{ type: "custom_message", customType: "note", content: "drafted message", display: false },
			];
			if (editable.length > 0) {
				const target = pick(editable);
				drafts.push({ type: "context_edit", targetId: target.id, replacement: null });
				drafts.push({ type: "context_edit", targetId: target.id, replacement: { content: "edited" } });
			}
			return drafts;
		};

		const fallbacks: string[] = [];
		let compared = 0;
		for (let history = 0; history < 8; history++) {
			const dir = realpathSync(mkdtempSync(join(tmpdir(), "boundary-preview-")));
			dirs.push(dir);
			const writer = SessionManager.create(dir, dir);
			for (let step = 0; step < 14; step++) {
				const roll = random();
				if (roll < 0.25)
					writer.appendMessage({ role: "user", content: "question " + step, timestamp: 1000 + step });
				else if (roll < 0.5)
					writer.appendMessage({
						role: "assistant",
						content: [{ type: "text", text: "answer " + step }],
						stopReason: "stop",
						timestamp: 1000 + step + 100,
					} as never);
				else if (roll < 0.62) writer.appendCustomEntry("note", { step });
				else if (roll < 0.72) writer.appendCustomMessageEntry("note", "custom " + step, false);
				else if (roll < 0.82)
					writer.appendCustomEntry("compaction.agent-checkpoint", {
						schema: "senpi.compaction.agent-checkpoint.v1",
						data: { agentName: "builder", timestamp: 1000 + step },
					});
				else if (roll < 0.88) {
					const editable = writer
						.getBranchStructure()
						.find((entry) => entry.type === "message" && entry.message.role === "user");
					if (editable)
						writer.appendContextEdit(editable.id, step % 2 === 0 ? null : { content: "edited " + step });
				} else if (roll < 0.94) {
					const first = writer.getBranchStructure().find((entry) => entry.type === "message");
					if (first) {
						writer.branch(first.id);
						if (random() < 0.5)
							writer.appendMessage({ role: "user", content: "branched " + step, timestamp: 5000 + step });
						else writer.branch(writer.getBranchStructure().at(-1)?.id ?? first.id);
					}
				} else {
					const kept = writer.getBranchStructure().find((entry) => entry.type === "message");
					if (kept) writer.appendCompaction("summary " + step, kept.id, 100 + step, { kept: step }, false);
				}
			}
			const file = writer.getSessionFile();
			if (!file) throw new Error("expected a session file");
			writer.dispose();

			for (const reopen of [false, true]) {
				const manager = reopen
					? await SessionManager.openAsync(file, dir, dir)
					: SessionManager.open(file, dir, dir);
				const harness = await createHarness({
					sessionManager: manager,
					persistSession: false,
					restoreSessionContext: true,
				});
				harnesses.push(harness);
				const drafts = draftsFor(manager);
				for (const batch of [[], ...drafts.map((draft) => [draft]), drafts, drafts.slice(0, 2), drafts.slice(2)]) {
					const fresh = materialisedPreview(manager, batch);
					const inMemory = inMemoryPreview(harness.session, batch);
					if (inMemory === undefined) {
						fallbacks.push(`${history}/${reopen}/${batch.map((draft) => draft.type).join("+")}`);
						continue;
					}
					compared += 1;
					expect(shape(inMemory)).toEqual(shape(await fresh));
				}
				harness.cleanup();
				harnesses.pop();
				if (reopen) manager.dispose();
			}
		}
		expect(compared).toBeGreaterThan(50);
		expect(fallbacks.every((name) => name.includes("context_edit+context_edit"))).toBe(true);
		expect(fallbacks.length).toBeLessThanOrEqual(32);
	});
});
