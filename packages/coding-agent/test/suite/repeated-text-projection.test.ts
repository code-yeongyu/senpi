import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENVIRONMENT_CONTEXT_MESSAGE_TYPE } from "../../src/core/environment-context.ts";
import { convertToLlm, convertToLlmForTransport } from "../../src/core/messages.ts";
import { projectRepeatedText } from "../../src/core/repeated-text.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { sentByLane } from "../helpers/anthropic-subscription-sent-messages.ts";

const OUTPUT = Array.from({ length: 20 }, (_, row) => `row ${row} of the finished cell`).join("\n");
const PEEK_HEADING = "Eval cell c1 (js) is completed.";
const NOTICE_HEADING = "<system-reminder>Detached eval cell c1 (js) completed.";
const NOTICE_END = "Kernel state updated.</system-reminder>";

function assistant(callId: string, stopReason: AssistantMessage["stopReason"] = "toolUse"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "toolCall", id: callId, name: "eval", arguments: { action: "peek", cell_id: "c1" } }],
		api: "test-api",
		provider: "test-provider",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: 1,
	};
}

function declared(heading: string, output: string) {
	return { repeatableText: [{ source: "eval cell c1", start: heading.length + 1, length: output.length }] };
}

function peek(callId: string, output = OUTPUT): AgentMessage {
	return {
		role: "toolResult",
		toolCallId: callId,
		toolName: "eval",
		content: [{ type: "text", text: `${PEEK_HEADING}\n${output}` }],
		details: declared(PEEK_HEADING, output),
		isError: false,
		timestamp: 2,
	};
}

function notice(output = OUTPUT): AgentMessage {
	return {
		role: "custom",
		customType: "senpi-codemode:notification",
		content: `${NOTICE_HEADING}\n${output}\n${NOTICE_END}`,
		display: false,
		details: declared(NOTICE_HEADING, output),
		timestamp: 3,
	};
}

function send(messages: AgentMessage[]): Message[] {
	return projectRepeatedText(convertToLlmForTransport(messages, { blockImages: false }));
}

function textOf(message: Message | undefined): string {
	if (message === undefined) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
}

describe("a peeked cell's notice in a session file, as the Claude subscription lane sends it", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "repeated-text-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	function addNotice(session: SessionManager): string {
		const content = `${NOTICE_HEADING}\n${OUTPUT}\n${NOTICE_END}`;
		const details = declared(NOTICE_HEADING, OUTPUT);
		return session.appendCustomMessageEntry("senpi-codemode:notification", content, false, details);
	}

	function peekedSession() {
		const session = SessionManager.create(dir, dir);
		const promptId = session.appendMessage({ role: "user", content: "run it", timestamp: 0 });
		session.appendMessage(assistant("p1"));
		const result = peek("p1");
		if (result.role === "toolResult") session.appendMessage(result);
		const noticeId = addNotice(session);
		const file = session.getSessionFile();
		if (file === undefined) throw new Error("the session has no file");
		return { session, promptId, noticeId, file };
	}

	async function copiesSent(session: SessionManager): Promise<{ peek: number; notice: number }> {
		const texts = (await sentByLane(convertToLlm((await session.buildSessionContext()).messages))).map(textOf);
		const copies = (heading: string) =>
			texts.filter((text) => text.includes(heading) && text.includes(OUTPUT)).length;
		return { peek: copies(PEEK_HEADING), notice: copies(NOTICE_HEADING) };
	}

	it("is sent once after the session is reopened or forked", async () => {
		const { session, file } = peekedSession();

		expect(await copiesSent(session)).toEqual({ peek: 1, notice: 0 });
		expect(await copiesSent(SessionManager.open(file))).toEqual({ peek: 1, notice: 0 });
		expect(await copiesSent(SessionManager.forkFrom(file, dir, join(dir, "fork")))).toEqual({ peek: 1, notice: 0 });
	});

	it("is whole once a compaction summarized the peek, live and reopened", async () => {
		const { session, noticeId, file } = peekedSession();
		expect(await copiesSent(session)).toEqual({ peek: 1, notice: 0 });

		session.appendCompaction("the cell ran", noticeId, 1000);

		expect(await copiesSent(session)).toEqual({ peek: 0, notice: 1 });
		expect(await copiesSent(SessionManager.open(file))).toEqual({ peek: 0, notice: 1 });
	});

	it("is whole on a branch that leaves the peek behind", async () => {
		const { session, promptId } = peekedSession();
		expect(await copiesSent(session)).toEqual({ peek: 1, notice: 0 });

		session.branch(promptId);
		addNotice(session);

		expect(await copiesSent(session)).toEqual({ peek: 0, notice: 1 });
	});

	it("is whole in a child session that never held the peek", async () => {
		const { session: parent, file } = peekedSession();
		expect(await copiesSent(parent)).toEqual({ peek: 1, notice: 0 });
		const child = SessionManager.create(dir, join(dir, "child"), { parentSession: file });
		child.appendMessage({ role: "user", content: "child task", timestamp: 0 });

		addNotice(child);

		expect(await copiesSent(child)).toEqual({ peek: 0, notice: 1 });
	});
});

describe("text two messages declare", () => {
	it("reaches the model once when the notice follows the peek, with the notice's own lines kept", () => {
		const sent = send([assistant("p1"), peek("p1"), notice()]).map(textOf);

		expect(sent[1]).toBe(`${PEEK_HEADING}\n${OUTPUT}`);
		expect(sent[2]).not.toContain("row 3 of the finished cell");
		expect(sent[2]).toContain("eval cell c1");
		expect(sent[2].startsWith(`${NOTICE_HEADING}\n`)).toBe(true);
		expect(sent[2].endsWith(`\n${NOTICE_END}`)).toBe(true);
	});

	it("reaches the model once when the peek follows the notice", () => {
		const sent = send([notice(), assistant("p1"), peek("p1")]).map(textOf);

		expect(sent[0]).toContain(OUTPUT);
		expect(sent[2]).not.toContain("row 3 of the finished cell");
	});

	it.each([
		{ name: "is not in the request", earlier: [] },
		{ name: "belongs to a failed turn that is not sent", earlier: [assistant("p1", "error"), peek("p1")] },
		{ name: "was a partial output", earlier: [assistant("p1"), peek("p1", OUTPUT.slice(0, 200))] },
		{
			name: "had its text cleared",
			earlier: [assistant("p1"), { ...peek("p1"), content: [{ type: "text", text: "[cleared]" }] } as AgentMessage],
		},
	])("stays whole when the earlier copy $name", ({ earlier }) => {
		expect(textOf(send([...earlier, notice()]).at(-1))).toContain(OUTPUT);
	});

	it("reaches the model once when an environment message leads the notice, before or after the peek", () => {
		const environment: AgentMessage = {
			role: "custom",
			customType: ENVIRONMENT_CONTEXT_MESSAGE_TYPE,
			content: "Today is another day.",
			display: false,
			timestamp: 3,
		};

		const before = send([environment, notice(), assistant("p1"), peek("p1")]).map(textOf);
		const after = send([assistant("p1"), peek("p1"), environment, notice()]).map(textOf);

		for (const texts of [before, after]) {
			expect(texts.filter((text) => text.includes("row 3 of"))).toHaveLength(1);
			expect(texts.filter((text) => text.includes("not repeated"))).toHaveLength(1);
			expect(texts.filter((text) => text.includes("Today is another day."))).toHaveLength(1);
		}
	});

	// A context handler hands the request on already converted, and extensions may copy its messages.
	it("reaches the model once when the messages were converted and copied before they are sent", () => {
		const converted = structuredClone(convertToLlm([assistant("p1"), peek("p1"), notice()]));

		const sent = send(converted).map(textOf);

		expect(sent[1]).toContain(OUTPUT);
		expect(sent[2]).not.toContain("row 3 of the finished cell");
	});

	it("stays whole when a message declares texts of different blocks", () => {
		const declared = notice() as Extract<AgentMessage, { role: "custom" }> & {
			details: { repeatableText: object[] };
		};
		const repeatableText = [...declared.details.repeatableText, { source: "another", start: 0, length: 5, block: 1 }];

		const sent = send([assistant("p1"), peek("p1"), { ...declared, details: { repeatableText } }]);

		expect(textOf(sent[2])).toContain(OUTPUT);
	});

	it("stays whole when a message declares a block its plain text does not have", () => {
		const plain = (text: string, block?: number): Message => ({
			role: "user",
			content: text,
			details: {
				repeatableText: [{ source: "eval cell c1", start: 0, length: text.length, ...(block && { block }) }],
			},
			timestamp: 1,
		});

		expect(projectRepeatedText([plain(OUTPUT), plain(OUTPUT, 1)]).map(textOf)).toEqual([OUTPUT, OUTPUT]);
	});

	// Other lanes, compaction summaries and side queries cut or drop messages after these conversions.
	it("stays whole in both copies when the messages are only converted", () => {
		const messages = [assistant("p1"), peek("p1"), notice()];

		for (const converted of [convertToLlm(messages), convertToLlmForTransport(messages, { blockImages: false })]) {
			expect(converted.filter((message) => textOf(message).includes(OUTPUT))).toHaveLength(2);
		}
	});

	it("is not projected again when a sent request is converted once more", () => {
		const sent = send([assistant("p1"), peek("p1"), notice(), assistant("p2"), peek("p2")]);

		expect(send(sent)).toEqual(sent);
	});

	it("keeps every request a prefix of the next one", () => {
		const history = [assistant("p1"), peek("p1"), notice(), assistant("p2"), peek("p2")];
		const whole = send(history);

		for (let count = 1; count < history.length; count++) {
			expect(send(history.slice(0, count))).toEqual(whole.slice(0, count));
		}
	});
});
