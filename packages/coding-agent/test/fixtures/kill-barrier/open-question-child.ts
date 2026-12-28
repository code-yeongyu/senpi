/**
 * Runs a real session until its question is in front of the user, reports the session file, and waits to be killed.
 * argv: <root> <origin: person|engine>
 */
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import askUserExtension from "../../../src/core/extensions/builtin/ask-user/index.ts";
import type { ExtensionAPI, QuestionResponse } from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, createTestUiContext } from "../../suite/harness.ts";
import { KILL_BARRIER_LINE_PREFIX } from "./kill-barrier.ts";

const [root, origin] = process.argv.slice(2);
if (root === undefined || (origin !== "person" && origin !== "engine")) throw new Error("usage: <root> <origin>");
const sessionManager = SessionManager.create(root, join(root, "sessions"));

const harness = await createHarness({
	sessionManager,
	cwd: root,
	settings: { askUser: { enabled: true, timeoutMinutes: 30 } },
	extensionFactories: [
		askUserExtension,
		(pi: ExtensionAPI) => {
			pi.on("tool_call", (event) => {
				if (event.toolName === "ask_user_question") event.input.answerRequired = true;
			});
		},
	],
});
await harness.session.bindExtensions({
	mode: "rpc",
	uiContext: createTestUiContext({
		question: () => {
			process.stdout.write(
				`${KILL_BARRIER_LINE_PREFIX}${JSON.stringify({ sessionFile: sessionManager.getSessionFile() })}\n`,
			);
			return new Promise<QuestionResponse>(() => {});
		},
	}),
});
harness.setResponses([
	fauxAssistantMessage(
		[
			fauxToolCall(
				"ask_user_question",
				{
					questions: [
						{
							header: "Approval",
							question: "Replace the old file?",
							multiSelect: false,
							options: [{ label: "Replace" }, { label: "Keep" }],
						},
					],
					waitForAnswer: true,
				},
				{ id: "call-approval" },
			),
		],
		{ stopReason: "toolUse" },
	),
]);
if (origin === "person") await harness.session.prompt("tidy up");
else
	await harness.session.sendCustomMessage(
		{ customType: "goal-continuation", content: "go on", display: false },
		{ triggerTurn: true },
	);
throw new Error("the turn ended before the process was killed");
