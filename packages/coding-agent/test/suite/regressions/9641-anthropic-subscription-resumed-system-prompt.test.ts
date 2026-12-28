import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { keepBindingThenClose } from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	blocks,
	claudeCodeExecutable,
	cleanupLanes,
	continuityDetails,
	lane,
	type WireRequest,
} from "../../helpers/anthropic-subscription-fake-messages-api.ts";

// senpi#9641: Claude Code records a conversation's first system prompt and tools in its transcript and, unless told not
// to, sends that record on every resume. senpi resumes on a changed prompt (oh-my-openagent#7884), so the old
// instructions kept going out.

const OLD = "Answer in French.";
const NEW = "Answer in Korean.";

const systemText = (request: WireRequest): string[] =>
	((request.system ?? []) as { text?: string }[]).map((block) => block.text ?? "");
const instructions = (text: unknown) => JSON.stringify(text).match(/Answer in \w+\./g);
const userTexts = (request: WireRequest): (string | undefined)[] =>
	request.messages
		.filter((message) => message.role === "user")
		.flatMap((message) => blocks(message).map((b) => b.text));

afterEach(cleanupLanes);

describe.runIf(claudeCodeExecutable !== undefined)("a resumed Claude Code session", () => {
	it.each(["full", "preset-append"])("sends the current system prompt and no older one (%s)", async (mode) => {
		const { requests, send, cwd } = await lane({ systemPromptMode: mode }, { gatedMarker: "off" });
		const sessionId = `resumed-system-prompt-${mode}`;
		const messages: Message[] = [];
		const turn = async (text: string, instruction: string) => {
			// `preset-append` takes the instruction from the project's AGENTS.md, `full` from senpi's own prompt.
			writeFileSync(join(cwd, "AGENTS.md"), instruction);
			messages.push({ role: "user", content: text, timestamp: messages.length + 1 });
			const tools = [{ name: "a_tool", description: instruction, parameters: Type.Object({}) }];
			const answer = await send({ systemPrompt: instruction, messages: [...messages], tools }, sessionId);
			expect(answer.errorMessage).toBeUndefined();
			messages.push(answer);
			return { request: requests.at(-1) as WireRequest, continuity: continuityDetails(answer) };
		};
		await turn("U1", OLD);

		const changed = await turn("U2", NEW);

		expect(changed.continuity).toEqual([expect.objectContaining({ kind: "fork", reason: "system_prompt_changed" })]);
		expect(instructions(changed.request.system)).toEqual([NEW]);
		expect(instructions(changed.request.tools)).toEqual([NEW]);
		expect(userTexts(changed.request)).toEqual(expect.arrayContaining(["U1", "U2"]));

		keepBindingThenClose(sessionId, "test_restart");
		const reopened = await turn("U3", NEW);

		// Resumed, not seeded again from the history: only a resume can bring the record back.
		expect(reopened.continuity).toEqual([expect.objectContaining({ kind: "fork" })]);

		// The prompt comes before the messages, so any other byte here would lose the cached conversation.
		expect(systemText(reopened.request)).toEqual(systemText(changed.request));
		expect(userTexts(reopened.request)).toEqual(expect.arrayContaining(["U1", "U2", "U3"]));
	});
});
