import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it } from "vitest";
import { prepareBranchEntries } from "../../../src/core/compaction/branch-summarization.ts";
import type { SessionEntry } from "../../../src/core/session-manager.ts";

const timestamp = "2026-01-01T00:00:00.000Z";

// #8917. A branch outside the selected suffix still contributes its file history.
it("reads the discarded prefix once and keeps earlier files when a summary crosses the budget", () => {
	const oldest: SessionEntry = {
		id: "old",
		parentId: null,
		timestamp,
		type: "branch_summary",
		fromId: "other",
		summary: "older history",
		details: { readFiles: ["a.ts"], modifiedFiles: ["b.ts"] },
	};
	const entries: SessionEntry[] = [
		oldest,
		{
			id: "cut",
			parentId: "old",
			timestamp,
			type: "compaction",
			firstKeptEntryId: "cut",
			tokensBefore: 200,
			summary: "more than one token",
		},
		{
			id: "note",
			parentId: "cut",
			timestamp,
			type: "custom_message",
			customType: "note",
			content: "note",
			display: true,
		},
		{
			id: "end",
			parentId: "note",
			timestamp,
			type: "message",
			message: { role: "user", content: "word".repeat(8), timestamp: 1 },
		},
	];
	let reads = 0;
	Object.defineProperty(entries, 0, {
		get() {
			reads++;
			return oldest;
		},
	});

	// Nine tokens already selected. At exactly 90% the oversized summary stays out.
	const atBoundary = prepareBranchEntries(entries, 10);
	expect(atBoundary.messages.map((message) => message.role)).toEqual(["custom", "user"]);
	expect(atBoundary.totalTokens).toBe(9);
	expect([...atBoundary.fileOps.read]).toEqual(["a.ts"]);
	expect([...atBoundary.fileOps.edited]).toEqual(["b.ts"]);
	expect(reads).toBe(1);

	const belowBoundary = prepareBranchEntries(entries, 11);
	expect(belowBoundary.messages.map((message) => message.role)).toEqual(["compactionSummary", "custom", "user"]);
	expect(belowBoundary.totalTokens).toBe(14);
});

// #8917. The refusal indexes count messages only, even with other entries between them.
it("keeps a long branch chronological across a refused turn and a non-message entry", () => {
	const entries: SessionEntry[] = Array.from({ length: 1024 }, (_, index) => ({
		id: String(index),
		parentId: index === 512 ? "refusal" : index ? String(index - 1) : null,
		timestamp,
		type: "message",
		message: { role: "user", content: "word", timestamp: index },
	}));
	entries.splice(
		512,
		0,
		{ id: "meta", parentId: "511", timestamp, type: "session_info", name: "midpoint" },
		{
			id: "refusal",
			parentId: "meta",
			timestamp,
			type: "message",
			message: fauxAssistantMessage("", { stopReason: "error", stopDetails: { type: "refusal" } }),
		},
	);

	const result = prepareBranchEntries(entries);
	expect(result.totalTokens).toBe(1023);
	expect(result.messages.map((message) => message.timestamp)).toEqual(
		Array.from({ length: 1023 }, (_, index) => (index < 511 ? index : index + 1)),
	);
});
