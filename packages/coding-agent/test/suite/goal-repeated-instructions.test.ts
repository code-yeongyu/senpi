import type { ExtensionContext, ExtensionToolContext } from "../../src/core/extensions/types.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ANTHROPIC_SUBSCRIPTION_COMPACT_ENTRY_TYPE } from "../../src/core/extensions/builtin/compaction/lane-policy.ts";
import { readGoal, writeGoal } from "../../src/core/extensions/builtin/goal/store.ts";
import { goalStoreRef } from "../../src/core/extensions/builtin/goal/store-ref.ts";
import { convertToLlm } from "../../src/core/messages.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { sentByLane } from "../helpers/anthropic-subscription-sent-messages.ts";
import {
	cleanAssistantStop,
	cleanupGoalMonitorTempDirs,
	createGoalHarness,
	makeGoalContext,
	runGoalHandlers,
} from "./goal-monitor-test-harness.ts";

const OBJECTIVE = "Ship the first report";
const CHANGED_OBJECTIVE = "Ship the second report";

function textOf(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

/** What each goal continuation of a request carries: the objective it names in full, or "short" for neither part. */
function carried(messages: readonly Message[]): string[] {
	return messages
		.map(textOf)
		.filter((text) => text.includes("Usage so far:"))
		.map((text) => {
			const objective = /<untrusted_objective>\n(.*)\n<\/untrusted_objective>/.exec(text)?.[1];
			const rules = text.includes("Completion audit") && text.includes("Blocked audit");
			if (objective !== undefined && rules) return objective;
			return objective === undefined && !rules ? "short" : "partial";
		});
}

describe("goal instructions repeated in one request on the Claude subscription lane", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "goal-repeated-"));
	});
	afterEach(async () => {
		rmSync(dir, { recursive: true, force: true });
		await cleanupGoalMonitorTempDirs();
	});

	async function request(session: SessionManager): Promise<Message[]> {
		return sentByLane(convertToLlm((await session.buildSessionContext()).messages));
	}

	/** One process working on a session: `wake` ends a turn and stores the continuation the goal answers it with. */
	async function open(session: SessionManager) {
		const harness = createGoalHarness();
		const ctx = { ...(await makeGoalContext([], "unused")), sessionManager: session } as unknown as ExtensionContext;
		let turn = 0;
		let stored = 0;
		const store = () => {
			let id = "";
			for (const { message } of harness.sent.slice(stored)) {
				const { customType, content, display, details } = message as typeof message & { details?: unknown };
				id = session.appendCustomMessageEntry(customType, content, display, details);
			}
			stored = harness.sent.length;
			return id;
		};
		return {
			ctx,
			sent: harness.sent,
			start: async (reason: string) => {
				await runGoalHandlers(harness.handlers, "session_start", { type: "session_start", reason }, ctx);
				store();
			},
			create: () =>
				harness.tools
					.get("create_goal")
					?.execute("create", { objective: OBJECTIVE }, undefined, undefined, ctx as ExtensionToolContext),
			wake: async () => {
				turn += 1;
				const answer = cleanAssistantStop();
				if (answer.role !== "assistant") throw new Error("Expected an assistant message");
				const message = { ...answer, content: [{ type: "text" as const, text: `step ${turn} of ${dir}` }] };
				session.appendMessage(message);
				await runGoalHandlers(harness.handlers, "agent_start", { type: "agent_start" }, ctx);
				await runGoalHandlers(harness.handlers, "agent_end", { type: "agent_end", messages: [message] }, ctx);
				const id = store();
				if (id === "") throw new Error("The goal sent no continuation");
				return id;
			},
		};
	}

	async function working() {
		const session = SessionManager.create(dir, dir);
		const promptId = session.appendMessage({ role: "user", content: "start", timestamp: 0 });
		const process = await open(session);
		await process.start("startup");
		await process.create();
		return { session, process, promptId };
	}

	function changeTodo(session: SessionManager, content: string): void {
		const phases = [{ name: "Work", tasks: [{ content, status: "in_progress" }] }];
		session.appendMessage({
			role: "toolResult",
			toolCallId: content,
			toolName: "todo",
			content: [{ type: "text", text: "ok" }],
			details: { op: "init", phases, storage: "session" },
			isError: false,
			timestamp: 0,
		});
	}

	it("go out whole first, then as a pointer that still carries the usage", async () => {
		const { session, process } = await working();
		for (let turn = 0; turn < 3; turn++) await process.wake();

		const sent = await request(session);

		expect(carried(sent)).toEqual([OBJECTIVE, "short", "short"]);
		expect(textOf(sent.at(-1) as Message)).toContain("Time spent pursuing goal:");
		expect(textOf(sent.at(-1) as Message)).toContain("the goal instructions");
	});

	it("stay whole for the first wake after the objective or the todo list changed", async () => {
		const { session, process } = await working();
		await process.wake();
		await process.wake();
		const goal = await readGoal(goalStoreRef(session, process.ctx.cwd));
		if (goal === null) throw new Error("Expected a goal");
		await writeGoal(goalStoreRef(session, process.ctx.cwd), { ...goal, objective: CHANGED_OBJECTIVE });
		await process.wake();
		await process.wake();
		expect(carried(await request(session))).toEqual([OBJECTIVE, "short", CHANGED_OBJECTIVE, "short"]);

		changeTodo(session, "write the summary");
		await process.wake();
		await process.wake();
		expect(carried(await request(session)).slice(4)).toEqual([CHANGED_OBJECTIVE, "short"]);
	});

	it("are whole again once a compaction removed the earlier copy", async () => {
		const { session, process } = await working();
		await process.wake();
		const kept = await process.wake();
		expect(carried(await request(session))).toEqual([OBJECTIVE, "short"]);

		session.appendCompaction("work so far", kept, 1000);
		await process.wake();

		expect(carried(await request(session))).toEqual([OBJECTIVE, "short"]);
	});

	it("are whole for the first wake after Claude Code compacted its own transcript", async () => {
		const { session, process } = await working();
		await process.wake();
		await process.wake();

		session.appendCustomEntry(ANTHROPIC_SUBSCRIPTION_COMPACT_ENTRY_TYPE, { uuid: "boundary" });
		await process.wake();
		await process.wake();

		expect(carried(await request(session))).toEqual([OBJECTIVE, "short", OBJECTIVE, "short"]);
	});

	it("are whole for the first wake after the session is reopened or forked", async () => {
		const { session, process } = await working();
		await process.wake();
		await process.wake();
		const file = session.getSessionFile();
		if (file === undefined) throw new Error("the session has no file");
		const goal = await readGoal(goalStoreRef(session, process.ctx.cwd));
		if (goal === null) throw new Error("Expected a goal");

		for (const again of [SessionManager.open(file), SessionManager.forkFrom(file, dir, join(dir, "fork"))]) {
			const next = await open(again);
			await writeGoal(goalStoreRef(again, next.ctx.cwd), goal);
			await next.start("resume");
			await next.wake();
			await next.wake();
			const texts = carried(await request(again));
			expect(texts.slice(0, 2)).toEqual([OBJECTIVE, "short"]);
			expect(texts[2]).toBe(OBJECTIVE);
			expect(texts.at(-1)).toBe("short");
		}
	});

	it("are whole on a branch and in a child session that never held them", async () => {
		const { session, process, promptId } = await working();
		await process.wake();
		await process.wake();

		session.branch(promptId);
		await process.wake();
		expect(carried(await request(session))).toEqual([OBJECTIVE]);

		const child = SessionManager.create(dir, join(dir, "child"), { parentSession: session.getSessionFile() });
		child.appendMessage({ role: "user", content: "child task", timestamp: 0 });
		const childProcess = await open(child);
		await childProcess.start("startup");
		await childProcess.create();
		await childProcess.wake();
		expect(carried(await request(child))).toEqual([OBJECTIVE]);
	});

	it("are whole when the request is rebuilt without the earlier copy, and never change what was sent", async () => {
		const { session, process } = await working();
		let before: Message[] = [];
		for (let turn = 0; turn < 7; turn++) {
			if (turn === 4) changeTodo(session, "check the numbers");
			await process.wake();
			const sent = await request(session);
			expect(sent.slice(0, before.length)).toEqual(before);
			before = sent;
		}
		// The stall check in front of a later continuation moves the declared text.
		expect(before.map(textOf).some((text) => text.startsWith("<goal_stall_check>"))).toBe(true);
		expect(carried(before)).toEqual([OBJECTIVE, "short", "short", "short", OBJECTIVE, "short", "short"]);

		const messages = convertToLlm((await session.buildSessionContext()).messages);
		const first = messages.findIndex((message) => textOf(message).includes("Usage so far:"));
		expect(carried(await sentByLane(messages.slice(first + 1)))[0]).toBe(OBJECTIVE);
	});
});
