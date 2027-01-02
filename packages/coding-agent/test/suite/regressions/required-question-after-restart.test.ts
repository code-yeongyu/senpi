import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import askUserExtension from "../../../src/core/extensions/builtin/ask-user/index.ts";
import type { QuestionRequest, QuestionResponse } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { KILL_BARRIER_LINE_PREFIX } from "../../fixtures/kill-barrier/kill-barrier.ts";
import { createHarness, createTestUiContext, getMessageText, type Harness } from "../harness.ts";

// A question that gates an action keeps gating it when the engine is killed while the question is open. Each case kills
// a real engine process with SIGKILL and opens the session file it left.
const CHILD = join(import.meta.dirname, "../../fixtures/kill-barrier/open-question-child.ts");
const REFUSED = "do not take the action it gates";
const HALF_HOUR_MS = 30 * 60_000;
const roots: string[] = [];
const children: ChildProcess[] = [];
const harnesses: Harness[] = [];

afterEach(() => {
	vi.useRealTimers();
	for (const child of children.splice(0)) child.kill("SIGKILL");
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** The session file of an engine killed while its question waited for an answer. */
async function killedWithOpenQuestion(origin: "person" | "engine" = "person"): Promise<string> {
	const root = mkdtempSync(join(tmpdir(), "open-question-"));
	roots.push(root);
	const child = spawn("bun", [CHILD, root, origin], {
		env: { ...process.env, TMPDIR: root },
		stdio: ["ignore", "pipe", "pipe"],
	});
	children.push(child);
	const reached = Promise.withResolvers<string>();
	const exited = new Promise<NodeJS.Signals | null>((resolve) =>
		child.once("exit", (_code, signal) => resolve(signal)),
	);
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	createInterface({ input: child.stdout }).on("line", (line) => {
		if (line.startsWith(KILL_BARRIER_LINE_PREFIX))
			reached.resolve(JSON.parse(line.slice(KILL_BARRIER_LINE_PREFIX.length)).sessionFile);
	});
	void exited.then(() => reached.reject(new Error(`the engine ended before its question opened: ${stderr}`)));
	const file = await reached.promise;
	child.kill("SIGKILL");
	expect(await exited).toBe("SIGKILL");
	return file;
}

/** Opens `file` as a restarted engine does. The model takes the action unless its context refuses it. */
async function reopen(file: string, { continued = false, headless = false } = {}) {
	const replaced = vi.fn();
	const shown = vi.fn();
	const answer = Promise.withResolvers<QuestionResponse>();
	const harness = await createHarness({
		sessionManager: SessionManager.open(file),
		restoreSessionContext: true,
		settings: { askUser: { enabled: true, timeoutMinutes: 30 } },
		sessionStartEvent: {
			type: "session_start",
			reason: headless ? "startup" : "resume",
			...(continued && { continued }),
		},
		extensionFactories: [askUserExtension],
		tools: [
			{
				name: "replace_file",
				label: "Replace",
				description: "Replaces the old file",
				parameters: Type.Object({}),
				execute: async () => {
					replaced();
					return { content: [{ type: "text", text: "replaced" }], details: {} };
				},
			},
		],
	});
	harnesses.push(harness);
	harness.setResponses(
		Array.from({ length: 4 }, () => (context) => {
			const texts = context.messages.map((message) => getMessageText(message));
			const approved = texts.some((text) => text.includes("Approval: Replace"));
			const settled = texts.includes("replaced") || (!approved && texts.some((text) => text.includes(REFUSED)));
			return settled
				? fauxAssistantMessage("done")
				: fauxAssistantMessage([fauxToolCall("replace_file", {})], { stopReason: "toolUse" });
		}),
	);
	const uiContext = createTestUiContext(
		headless
			? {}
			: {
					question: (request: QuestionRequest, options) => {
						shown(request, options);
						return answer.promise;
					},
				},
	);
	await harness.session.bindExtensions(headless ? { mode: "print" } : { mode: "rpc", uiContext });
	await harness.session.waitForIdle();
	return { harness, replaced, shown, answer };
}

async function outcomes(harness: Harness): Promise<unknown[]> {
	return (await harness.sessionManager.getBranch()).flatMap((entry) =>
		entry.type === "custom" && entry.customType === "ask-user:settlement" ? [entry.data] : [],
	);
}

const rewrite = (file: string, change: (line: string) => string | undefined): void =>
	writeFileSync(
		file,
		`${readFileSync(file, "utf8")
			.split("\n")
			.filter(Boolean)
			.flatMap((line) => change(line) ?? [])
			.join("\n")}\n`,
	);

describe.skipIf(process.platform === "win32")("a question that gates an action, after the engine was killed", () => {
	it.each(["person", "engine"] as const)(
		"is shown again as it was asked, and nothing goes on until the answer (run started by: %s)",
		async (origin) => {
			const file = await killedWithOpenQuestion(origin);
			const { harness, shown, answer, replaced } = await reopen(file, { continued: true });

			expect(shown).toHaveBeenCalledOnce();
			expect(shown.mock.calls[0]?.[0]).toMatchObject({
				requestId: "call-approval",
				required: true,
				waitForAnswer: true,
				questions: [
					{
						header: "Approval",
						question: "Replace the old file?",
						options: [{ label: "Replace" }, { label: "Keep" }],
					},
				],
			});
			// An update that would start a turn waits as well.
			await harness.session.sendCustomMessage(
				{ customType: "goal-continuation", content: "go on", display: false },
				{ triggerTurn: true },
			);
			await harness.session.waitForIdle();
			expect(harness.faux.state.callCount).toBe(0);

			answer.resolve({ status: "answered", answers: { q1: { selected: ["Replace"] } }, unanswered: [] });
			await vi.waitFor(() => expect(replaced).toHaveBeenCalledOnce());
			expect(await outcomes(harness)).toEqual([{ requestId: "call-approval", status: "answered" }]);
		},
	);

	it("ends as refused when nobody answers", async () => {
		const { harness, answer, replaced } = await reopen(await killedWithOpenQuestion("engine"), { continued: true });

		answer.resolve({ status: "timed_out", answers: {}, unanswered: ["q1"], autoResolvedAfterMs: HALF_HOUR_MS });
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBeGreaterThan(0));
		await harness.session.waitForIdle();

		expect(replaced).not.toHaveBeenCalled();
		expect(await outcomes(harness)).toEqual([{ requestId: "call-approval", status: "timed_out", rejected: true }]);
	});

	it.each(["its time ran out", "its record is damaged", "its record is missing"] as const)(
		"is refused without being shown when %s",
		async (why) => {
			const file = await killedWithOpenQuestion("engine");
			rewrite(file, (line) => {
				const entry = JSON.parse(line);
				if (entry.customType !== "ask-user:question") return line;
				if (why === "its record is missing") return undefined;
				if (why === "its record is damaged") delete entry.data.asked.questions[0].question;
				else entry.data.asked.askedAtMs -= HALF_HOUR_MS;
				return JSON.stringify(entry);
			});
			const { harness, shown, replaced } = await reopen(file, { continued: true });
			await vi.waitFor(() => expect(harness.faux.state.callCount).toBeGreaterThan(0));
			await harness.session.waitForIdle();

			expect(shown).not.toHaveBeenCalled();
			expect(replaced).not.toHaveBeenCalled();
			const status = why === "its time ran out" ? "timed_out" : "orphaned-after-restart";
			expect(await outcomes(harness)).toEqual([{ requestId: "call-approval", status, rejected: true }]);
		},
	);

	it("ends as refused when the user dismisses it", async () => {
		const { harness, answer, replaced } = await reopen(await killedWithOpenQuestion("engine"), { continued: true });

		answer.resolve({ status: "cancelled", cancelOrigin: "user", answers: {}, unanswered: ["q1"] });
		await vi.waitFor(() => expect(harness.faux.state.callCount).toBeGreaterThan(0));
		await harness.session.waitForIdle();

		expect(replaced).not.toHaveBeenCalled();
		expect(await outcomes(harness)).toEqual([{ requestId: "call-approval", status: "cancelled", rejected: true }]);
	});

	it("keeps its first deadline and comes back after the session was closed over it", async () => {
		const file = await killedWithOpenQuestion("engine");
		const first = await reopen(file, { continued: true });
		expect(first.shown).toHaveBeenCalledOnce();
		await first.harness.getExtensionRunner().emit({ type: "session_shutdown", reason: "quit" });
		await first.harness.session.waitForIdle();
		expect(first.harness.faux.state.callCount).toBe(0);
		expect(await outcomes(first.harness)).toEqual([]);

		const second = await reopen(file, { continued: true });

		expect(second.shown).toHaveBeenCalledOnce();
		expect(second.shown.mock.calls[0]?.[0]).toEqual(first.shown.mock.calls[0]?.[0]);
		const deadline = (calls: typeof first.shown): number => calls.mock.calls[0]?.[1].getDeadlineAtMs();
		expect(deadline(second.shown)).toBe(deadline(first.shown));
		expect(second.harness.faux.state.callCount).toBe(0);
	});

	it("is refused in print mode, where nobody can be asked", async () => {
		const { harness, replaced } = await reopen(await killedWithOpenQuestion(), { headless: true });
		expect(harness.faux.state.callCount).toBe(0);

		await harness.session.prompt("go on");

		expect(replaced).not.toHaveBeenCalled();
		expect(await outcomes(harness)).toEqual([
			{ requestId: "call-approval", status: "orphaned-after-restart", rejected: true },
		]);
	});
});
