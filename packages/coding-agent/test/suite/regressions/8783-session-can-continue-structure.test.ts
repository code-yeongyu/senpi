import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { llmContextRoles } from "../../../src/core/llm-context-roles.ts";
import { convertToLlm } from "../../../src/core/messages.ts";
import { isSkeleton } from "../../../src/core/session-entry-skeleton.ts";
import { buildSessionProjection, type SessionEntry, SessionManager } from "../../../src/core/session-manager.ts";
import { assistantMsg, userMsg } from "../../utilities.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#8783: the synchronous boundary check projects the branch's content-free structure (senpi#3968, senpi#7775). Its
// messages are skeletons, so they must never reach `convertToLlm`'s body converters; the check reads roles only, and
// those roles must agree with what `convertToLlm` sends from the materialized history.

/** The structure's entries, each bodiless text part of a skeleton reply counting the reads of its absent `text`. */
function countTextReads(entries: SessionEntry[], reads: { count: number }): SessionEntry[] {
	return entries.map((entry) => {
		if (entry.type !== "message" || entry.message.role !== "assistant" || !isSkeleton(entry.message)) return entry;
		const content = entry.message.content.map((part) =>
			part.type === "text"
				? Object.defineProperty({ ...part }, "text", {
						get: () => {
							reads.count++;
							return undefined;
						},
					})
				: part,
		);
		return { ...entry, message: { ...entry.message, content } };
	});
}

const body = (label: string) => `${label}: ${"body text ".repeat(300)}`;

function failedToolTurn() {
	return {
		...assistantMsg(body("failed attempt")),
		content: [{ type: "toolCall" as const, id: "failed-call", name: "read", arguments: { path: body("path") } }],
		stopReason: "error" as const,
		errorMessage: body("provider error"),
	};
}

function writePagedSession(dir: string): string {
	const session = SessionManager.create(dir, dir);
	session.appendMessage(userMsg(body("first question")));
	const fork = session.appendMessage(assistantMsg(body("first answer")));
	session.appendMessage(userMsg(body("abandoned question")));
	session.branchWithSummary(fork, body("branch summary"));
	const kept = session.appendMessage(userMsg(body("kept question")));
	session.appendMessage(failedToolTurn());
	session.appendMessage({
		role: "toolResult",
		toolCallId: "failed-call",
		toolName: "read",
		content: [{ type: "text", text: body("result of a failed turn") }],
		isError: false,
		timestamp: 1,
	});
	session.appendCompaction(body("compaction summary"), kept, 1000);
	session.appendCustomMessageEntry("probe", body("extension context"), false);
	for (const excludeFromContext of [true, false]) {
		session.appendMessage({
			role: "bashExecution",
			command: body("command"),
			output: body("output"),
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: 1,
			excludeFromContext,
		});
	}
	session.appendMessage(assistantMsg(body("answer after compaction")));
	const file = session.getSessionFile();
	session.dispose();
	if (file === undefined) throw new Error("expected a session file");
	return file;
}

describe("senpi#8783 boundary continuation over a paged session's structure", () => {
	let dir: string;
	const harnesses: Harness[] = [];

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "s8783-")));
	});

	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		rmSync(dir, { recursive: true, force: true });
	});

	it("reads the same roles from the structure that convertToLlm sends from the materialized history", async () => {
		const manager = SessionManager.open(writePagedSession(dir), dir);
		try {
			const structural = buildSessionProjection(manager.getBranchStructure(), manager.getLeafId());
			expect(structural.messages.some((message) => isSkeleton(message))).toBe(true);
			const materialized = await manager.buildSessionProjection();
			const sent = convertToLlm(materialized.messages).map((message) => message.role);

			expect(llmContextRoles(structural.messages)).toEqual(sent);
			expect(sent).toEqual(["user", "user", "user", "user", "user", "assistant"]);
		} finally {
			manager.dispose();
		}
	});

	it("continues from a pre-settlement boundary on a reopened session without reading a skeleton reply's text", async () => {
		let requested = false;
		const requests: string[] = [];
		const harness = await createHarness({
			sessionManager: SessionManager.open(writePagedSession(dir), dir),
			restoreSessionContext: true,
			extensionFactories: [
				(pi) => {
					pi.on("agent_before_settle", () => {
						if (requested) return;
						requested = true;
						return {
							entries: [
								{
									type: "custom_message",
									customType: "test-continuation",
									content: "continue now",
									display: false,
								},
							],
							continue: true,
						};
					});
				},
			],
		});
		harnesses.push(harness);
		const textReads = { count: 0 };
		const structure = harness.sessionManager.getBranchStructure.bind(harness.sessionManager);
		vi.spyOn(harness.sessionManager, "getBranchStructure").mockImplementation(() =>
			countTextReads(structure(), textReads),
		);
		harness.setResponses([
			fauxAssistantMessage("first"),
			(context) => {
				requests.push(JSON.stringify(context.messages));
				return fauxAssistantMessage("second");
			},
		]);

		await harness.session.prompt("next question");

		expect(requests[0]).toContain("continue now");
		expect(harness.eventsOfType("agent_start")).toHaveLength(2);
		expect(textReads.count).toBe(0);
	});
});
