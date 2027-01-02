import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createChecks, evidenceDir, guardRealAuth, installCleanupHooks } from "./common.mjs";

const CTRL_SEP = ["<", "|", "sep", "|", ">"].join("");
const BANG_RUN_300 = /!{300}/;

export const TTSR_SCENARIOS = [
	"ttsr-collapse",
	"ttsr-leak",
	"ttsr-repetitive-turns",
	"ttsr-paragraph-loop",
	"ttsr-near-duplicate-loop",
	"ttsr-echoed-tags",
	"ttsr-right-answers",
];

// Shape of session 01a06648: the model re-announced the same planning step for minutes as
// plain text without ever issuing the tool call. Three byte-identical paragraphs per cycle,
// three cycles, blank-line separated; only the paragraph-repeat mechanism can see it.
const PARAGRAPH_LOOP_CYCLE = [
	"Now I'm writing the actual DAG code: setting up the shared context block with rules and tool guidance, then each research lane with its own scoped prompt and report path.",
	"I'm setting up the goal and todo registration, then writing out the full DAG with all seven lanes, synth, and verify nodes in a single dispatch cell.",
	"I'm now running the actual DAG start and capturing the run ID to track progress across all the parallel lanes before summarizing.",
];
const PARAGRAPH_LOOP_TEXT = `${Array.from({ length: 3 }, () => PARAGRAPH_LOOP_CYCLE.join("\n\n")).join("\n\n")}\n\n`;

// Shape of session 01a0a38c: the model restated one action for twelve minutes without ever
// issuing the tool call, paraphrasing itself every time, so no two paragraphs are byte-identical
// and only the near-duplicate frequency mechanism can see it.
const NEAR_DUPLICATE_OPENERS = [
	"I'm assembling the final delivery now",
	"I'm putting together the final payload",
	"I'm compiling the delivery code",
	"I'm writing out the final assembly",
	"I'm finalizing the delivery path",
];
const NEAR_DUPLICATE_TAILS = [
	"downloading the images, building both captions, linting them, and sending both batches",
	"fetching the images, assembling both captions, running the lint pass, and dispatching both batches",
	"pulling the images, composing both captions, checking the lint, and delivering both batches",
];
const NEAR_DUPLICATE_PARAGRAPHS = Array.from({ length: 15 }, (_, index) => {
	const opener = NEAR_DUPLICATE_OPENERS[index % NEAR_DUPLICATE_OPENERS.length];
	const tail = NEAR_DUPLICATE_TAILS[index % NEAR_DUPLICATE_TAILS.length];
	return `${opener}: ${tail} to the channel with attachments.`;
});
const NEAR_DUPLICATE_TEXT = `${NEAR_DUPLICATE_PARAGRAPHS.join("\n\n")}\n\n`;

function readFirstPersistedAssistant(box) {
	const files = readdirSync(box.sessionDir, { recursive: true, encoding: "utf8" })
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(box.sessionDir, name));
	for (const file of files) {
		for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
			if (!line.trim()) continue;
			const entry = JSON.parse(line);
			if (entry.type === "message" && entry.message?.role === "assistant") return entry.message;
		}
	}
	return undefined;
}

function assistantText(message) {
	if (message === undefined || !Array.isArray(message.content)) return "";
	return message.content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("");
}

function countOccurrences(haystack, needle) {
	let count = 0;
	let index = haystack.indexOf(needle);
	while (index !== -1) {
		count += 1;
		index = haystack.indexOf(needle, index + needle.length);
	}
	return count;
}

export function isTtsrScenario(name) {
	return TTSR_SCENARIOS.includes(name);
}

function check(name, pass, detail) {
	return { name, pass, detail };
}

function writeTtsrEvidence(slug, scenarioName, result, server) {
	const dir = evidenceDir(slug);
	writeFileSync(join(dir, `${scenarioName}-stdout.txt`), `${result.stdout}\n${result.stderr}`);
	writeFileSync(join(dir, `${scenarioName}-requests.json`), JSON.stringify(server.requests, null, 2));
	process.stderr.write(`evidence: ${dir}\n`);
	return dir;
}

const REPEATED_STATUS_TURNS = [
	"I read this as continue supervising the portable matrix; it has started cleanly with 1 check green and 8 still pending.",
	"I read this as continue supervising the portable matrix; it has started cleanly with 2 checks green and 7 jobs pending.",
	"I read this as continue supervising the portable matrix; it has started cleanly with 3 checks green and 6 gates pending.",
];

function writeGoalMonitorFixture(box) {
	const eventLogPath = join(box.dir, "goal-monitor-events.jsonl");
	const extensionPath = join(box.dir, "goal-monitor-extension.mjs");
	const source = `
import { appendFileSync } from "node:fs";

const eventLogPath = ${JSON.stringify(eventLogPath)};
const record = (event) => appendFileSync(eventLogPath, JSON.stringify(event) + "\\n");

export default function(pi) {
	pi.on("session_start", () => {
		pi.events?.emit("terminal_monitor_state", { activeCount: 1 });
		record({ type: "monitor_state", activeCount: 1 });
	});
	pi.on("agent_end", (event) => {
		record({ type: "agent_end", aborted: event.aborted, abortSource: event.abortSource });
	});
	pi.on("tool_result", (event) => {
		if (event.toolName === "create_goal") record({ type: "goal_created" });
	});
	pi.events?.on("goal_continuation_scheduled", (data) => {
		record({ type: "goal_continuation_scheduled", data });
	});
}
`;
	writeFileSync(extensionPath, source);
	return { extraArgs: ["--extension", extensionPath], eventLogPath };
}

function readGoalState(box) {
	const goalDir = join(box.sessionDir, "extensions", "goal");
	if (!existsSync(goalDir)) return undefined;
	const goalFile = readdirSync(goalDir)
		.filter((name) => name.endsWith(".json"))
		.map((name) => join(goalDir, name))
		.at(0);
	return goalFile === undefined ? undefined : JSON.parse(readFileSync(goalFile, "utf8"));
}

function readFixtureEvents(path) {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split(/\r?\n/)
		.filter(Boolean)
		.map((line) => JSON.parse(line));
}

async function runRepetitiveTurnsScenario({ apiName, driveTurn, evidenceSlug, checks, guard, finalMarker, scenarioName }) {
	const { box, server, result, prepared } = await driveTurn({
		apiName,
		turns: [
			{ text: REPEATED_STATUS_TURNS[0] },
			{ toolCalls: [{ name: "create_goal", args: { objective: "Keep the live monitor wait active" } }] },
			{ text: REPEATED_STATUS_TURNS[1] },
			{ text: finalMarker },
		],
		prompt: `Report status repeatedly and finish with ${finalMarker}.`,
		extraArgs: ["--approve"],
		followUpPrompts: ["Create a Goal and continue monitoring"],
		prepareSandbox: writeGoalMonitorFixture,
		timeoutMs: 180000,
	});

	try {
		const output = `${result.stdout}\n${result.stderr}`;
		const allBodies = JSON.stringify(server.requests.map((r) => r.body ?? r.raw ?? ""));
		const goalState = readGoalState(box);
		const fixtureEvents = readFixtureEvents(prepared.eventLogPath);
		const goalCreatedIndex = fixtureEvents.findIndex((event) => event.type === "goal_created");
		const systemAbortIndex = fixtureEvents.findIndex(
			(event) => event.type === "agent_end" && event.aborted === true && event.abortSource === "system",
		);
		const recoveryIndex = fixtureEvents.findIndex(
			(event, index) => index > systemAbortIndex && event.type === "agent_end" && event.abortSource === undefined,
		);
		const monitorScheduleIndex = fixtureEvents.findIndex(
			(event, index) =>
				index > goalCreatedIndex &&
				event.type === "goal_continuation_scheduled" &&
				event.data?.activeMonitorCount === 1,
		);
		checks.ok(`${scenarioName}: CLI exits zero`, result.code === 0 && !result.timedOut, `code=${result.code}`);
		checks.ok(
			`${scenarioName}: cross-turn repetition triggered an extra bounded turn`,
			server.requests.length === 4,
			`requests=${server.requests.length}`,
		);
		checks.ok(
			`${scenarioName}: repetitive-turns system-interrupt injected into a later request`,
			allBodies.includes("repetitive-turns"),
			`interruptPresent=${allBodies.includes("repetitive-turns")}`,
		);
		checks.ok(`${scenarioName}: recovery answer returned`, output.includes(finalMarker), `marker=${finalMarker}`);
		const hiddenRuntimeError = /Agent is already processing|Extension error \([^)]*\): This extension ctx is stale/.test(output);
		checks.ok(
			`${scenarioName}: no hidden runtime or stale-context errors`,
			!hiddenRuntimeError,
			`hiddenRuntimeError=${hiddenRuntimeError}`,
		);
		checks.ok(
			`${scenarioName}: final persisted Goal remains active`,
			goalState?.goal?.status === "active",
			`status=${goalState?.goal?.status ?? "missing"}`,
		);
		checks.ok(
			`${scenarioName}: active Goal exists before the TTSR system abort`,
			goalCreatedIndex >= 0 && systemAbortIndex > goalCreatedIndex,
			`goalCreatedIndex=${goalCreatedIndex} systemAbortIndex=${systemAbortIndex}`,
		);
		checks.ok(
			`${scenarioName}: TTSR system abort is followed by recovery with monitor wait live`,
			recoveryIndex > systemAbortIndex &&
				monitorScheduleIndex > goalCreatedIndex &&
				monitorScheduleIndex < recoveryIndex,
			`systemAbortIndex=${systemAbortIndex} recoveryIndex=${recoveryIndex} monitorScheduleIndex=${monitorScheduleIndex}`,
		);
		guard.assertUnchanged();
		if (evidenceSlug) {
			const dir = writeTtsrEvidence(evidenceSlug, scenarioName, result, server);
			writeFileSync(join(dir, `${scenarioName}-state.json`), JSON.stringify({ goalState, fixtureEvents }, null, 2));
		}
	} finally {
		await server.stop();
		box.cleanup();
	}
	process.exit(checks.finish() ? 0 : 1);
}

// senpi#10148: the answer is finished, then the engine's own context tags and filler repeat to the output limit.
const ECHOED_ANSWER = "The build is green and the pull request is merged.";
const ECHOED_LOOP = "<environment_context/>\nStop.\n\n(End.)\nSTOP.\n\n<system-reminder/>\n(Done.)\nEnd.\n".repeat(400);
const ECHOING_MODEL = "gemini-4-mock";

async function runEchoedTagsScenario({ apiName, driveTurn, evidenceSlug, checks, guard, finalMarker, scenarioName }) {
	const { box, server, result } = await driveTurn({
		apiName,
		turns: [{ text: `${ECHOED_ANSWER}\n${ECHOED_LOOP}`, chunks: 400 }, { text: finalMarker }],
		prompt: "Report the status.",
		extraArgs: ["--approve", "--model", ECHOING_MODEL],
		modelOverrides: { id: ECHOING_MODEL },
		followUpPrompts: ["And now finish."],
		timeoutMs: 120000,
	});
	try {
		const replayBody = JSON.stringify(server.requests[1]?.body ?? server.requests[1]?.raw ?? "");
		const reply = readFirstPersistedAssistant(box);
		checks.ok(`${scenarioName}: CLI exits zero`, result.code === 0 && !result.timedOut, `code=${result.code}`);
		checks.ok(
			`${scenarioName}: one request per prompt, no corrective turn`,
			server.requests.length === 2,
			`requests=${server.requests.length}`,
		);
		checks.ok(
			`${scenarioName}: the answer is kept as a completed reply without the echo`,
			reply?.stopReason === "stop" && assistantText(reply) === ECHOED_ANSWER,
			`stopReason=${reply?.stopReason ?? "missing"} chars=${assistantText(reply).length}/${ECHOED_LOOP.length}`,
		);
		checks.ok(
			`${scenarioName}: the next request carries the answer and not the echo`,
			replayBody.includes(ECHOED_ANSWER) && !replayBody.includes("(End.)"),
			`answer=${replayBody.includes(ECHOED_ANSWER)} echo=${replayBody.includes("(End.)")}`,
		);
		checks.ok(
			`${scenarioName}: the next prompt is answered`,
			`${result.stdout}`.includes(finalMarker) && !result.stdout.includes("(End.)"),
			`marker=${result.stdout.includes(finalMarker)}`,
		);
		guard.assertUnchanged();
		if (evidenceSlug) writeTtsrEvidence(evidenceSlug, scenarioName, result, server);
	} finally {
		await server.stop();
		box.cleanup();
	}
	process.exit(checks.finish() ? 0 : 1);
}

// senpi#10148: right answers the first version of the rule cut. Each must reach the session file whole, in one request.
const FENCE = "```";
const lines = (count, text) => Array.from({ length: count }, (_, index) => `  ${index}: ${text}\n`).join("");
const CARD = '<div class="card">\n  <h3>Title</h3>\n  <p>Some text for the card</p>\n  <a href="#">More</a>\n  <span>tag</span>\n</div>\n';
const RIGHT_ANSWERS = [
	["8 equal HTML cards", `Here it is:\n${FENCE}html\n${CARD.repeat(8)}${FENCE}\nPaste it into the page.`],
	["7 equal YAML jobs", `Here it is:\n${FENCE}yaml\n${lines(10, "run the usual thing").repeat(7)}${FENCE}\nThat is all.`],
	["6 equal blocks of test output", `It printed\n${FENCE}\n${lines(8, "expected the value to be there").repeat(6)}${FENCE}\nso the value is missing.`],
	["a log with engine tags, then the explanation", "The log says\n\n<system-reminder>\nThe build was slow.\n</system-reminder>\n\nSo the engine warned about the slow build."],
	["a tag that ends the answer", "The self-closing form is the one you want.\n\n**Example:**\n\n<environment_context/>"],
	["12 equal cards quoted in a fence", `They sent\n\n> ${FENCE}html\n${CARD.repeat(12).replace(/^(?=.)/gm, "> ")}> ${FENCE}\n\nand asked for one more.`],
	["a quoted reminder", "The reminder was this one.\n\n<system-reminder>\nStop now.\nEnd the turn.\n</system-reminder>\n\nThat is why it stopped."],
	["a tag to copy", "Use this tag on its own line:\n<environment_context/>\nThat is all you need."],
];

async function runRightAnswersScenario({ apiName, driveTurn, evidenceSlug, checks, guard, scenarioName }) {
	for (const [name, answer] of RIGHT_ANSWERS) {
		const { box, server, result } = await driveTurn({
			apiName,
			turns: [{ text: answer, chunks: 60 }, { text: "a corrective turn was not needed" }],
			prompt: "Answer.",
			extraArgs: ["--approve", "--model", ECHOING_MODEL],
			modelOverrides: { id: ECHOING_MODEL },
			timeoutMs: 120000,
		});
		try {
			const reply = readFirstPersistedAssistant(box);
			checks.ok(
				`${scenarioName}: ${name}`,
				result.code === 0 && server.requests.length === 1 && reply?.stopReason === "stop" && assistantText(reply) === answer,
				`code=${result.code} requests=${server.requests.length} stopReason=${reply?.stopReason} chars=${assistantText(reply).length}/${answer.length}`,
			);
			if (evidenceSlug) writeTtsrEvidence(evidenceSlug, `${scenarioName}-${name.replace(/\W+/g, "-")}`, result, server);
		} finally {
			await server.stop();
			box.cleanup();
		}
	}
	guard.assertUnchanged();
	process.exit(checks.finish() ? 0 : 1);
}

export async function runTtsrScenario({ scenarioName, apiName, driveTurn, evidenceSlug }) {
	installCleanupHooks();
	const checks = createChecks(`mock-loop.mjs --scenario ${scenarioName} --api ${apiName}`);
	const guard = guardRealAuth();
	const finalMarker = `SENPI-QA-${scenarioName.toUpperCase().replace(/-/g, "_")}-FINAL`;
	if (scenarioName === "ttsr-repetitive-turns") {
		return runRepetitiveTurnsScenario({ apiName, driveTurn, evidenceSlug, checks, guard, finalMarker, scenarioName });
	}
	if (scenarioName === "ttsr-echoed-tags") {
		return runEchoedTagsScenario({ apiName, driveTurn, evidenceSlug, checks, guard, finalMarker, scenarioName });
	}
	if (scenarioName === "ttsr-right-answers") {
		return runRightAnswersScenario({ apiName, driveTurn, evidenceSlug, checks, guard, scenarioName });
	}
	const collapse = scenarioName === "ttsr-collapse";
	const paragraphLoop = scenarioName === "ttsr-paragraph-loop";
	const nearDuplicateLoop = scenarioName === "ttsr-near-duplicate-loop";
	let firstTurn;
	if (collapse) {
		firstTurn = { reasoning: `analyzing the problem ${"!".repeat(600)}`, chunks: 40 };
	} else if (paragraphLoop) {
		firstTurn = { text: PARAGRAPH_LOOP_TEXT, chunks: 60 };
	} else if (nearDuplicateLoop) {
		firstTurn = { text: NEAR_DUPLICATE_TEXT, chunks: 60 };
	} else {
		firstTurn = { reasoning: `Thinking... ${CTRL_SEP} ${CTRL_SEP} ${CTRL_SEP} trailing garbage ${"x".repeat(400)}`, chunks: 20 };
	}
	const { box, server, result } = await driveTurn({
		apiName,
		turns: [firstTurn, { text: finalMarker }],
		prompt: `Analyze briefly and finish with ${finalMarker}.`,
		extraArgs: ["--approve"],
		timeoutMs: 120000,
	});

	try {
		const output = `${result.stdout}\n${result.stderr}`;
		const replayBody = JSON.stringify(server.requests[1]?.body ?? server.requests[1]?.raw ?? "");
		checks.ok(`${scenarioName}: CLI exits zero`, result.code === 0 && !result.timedOut, `code=${result.code}`);
		checks.ok(
			`${scenarioName}: exactly two model turns (abort + one bounded recovery)`,
			server.requests.length === 2,
			`requests=${server.requests.length}`,
		);
		if (collapse) {
			checks.ok(
				"ttsr-collapse: truncated garbage absent from recovery request",
				!BANG_RUN_300.test(replayBody),
				`bangRun300=${BANG_RUN_300.test(replayBody)}`,
			);
		} else if (paragraphLoop) {
			const firstParagraph = PARAGRAPH_LOOP_CYCLE[0];
			const replayOccurrences = countOccurrences(replayBody, JSON.stringify(firstParagraph).slice(1, -1));
			checks.ok(
				"ttsr-paragraph-loop: recovery request never replays the repeated paragraph",
				replayOccurrences <= 1,
				`firstParagraphOccurrences=${replayOccurrences} (streamed 3)`,
			);
			const aborted = readFirstPersistedAssistant(box);
			const persistedText = assistantText(aborted);
			checks.ok(
				"ttsr-paragraph-loop: persisted aborted message keeps the first cycle and is truncated at the first repeat",
				aborted?.stopReason === "aborted" &&
					countOccurrences(persistedText, firstParagraph) === 1 &&
					persistedText.includes("[output interrupted by stream rule]"),
				`stopReason=${aborted?.stopReason ?? "missing"} persistedOccurrences=${countOccurrences(persistedText, firstParagraph)} chars=${persistedText.length}/${PARAGRAPH_LOOP_TEXT.length}`,
			);
			checks.ok(
				"ttsr-paragraph-loop: collapse-repetition system-interrupt injected into the recovery request",
				replayBody.includes('rule=\\"collapse-repetition\\"'),
				`interruptPresent=${replayBody.includes("collapse-repetition")}`,
			);
		} else if (nearDuplicateLoop) {
			const distinct = new Set(NEAR_DUPLICATE_PARAGRAPHS).size;
			const lastParagraph = NEAR_DUPLICATE_PARAGRAPHS[NEAR_DUPLICATE_PARAGRAPHS.length - 1];
			const aborted = readFirstPersistedAssistant(box);
			const persistedText = assistantText(aborted);
			checks.ok(
				"ttsr-near-duplicate-loop: no paragraph repeats byte-exactly, so only the frequency rule can fire",
				distinct === NEAR_DUPLICATE_PARAGRAPHS.length,
				`distinct=${distinct}/${NEAR_DUPLICATE_PARAGRAPHS.length}`,
			);
			checks.ok(
				"ttsr-near-duplicate-loop: persisted aborted message is truncated before the streamed tail",
				aborted?.stopReason === "aborted" &&
					persistedText.length < NEAR_DUPLICATE_TEXT.length &&
					!persistedText.includes(lastParagraph) &&
					persistedText.includes("[output interrupted by stream rule]"),
				`stopReason=${aborted?.stopReason ?? "missing"} chars=${persistedText.length}/${NEAR_DUPLICATE_TEXT.length}`,
			);
			checks.ok(
				"ttsr-near-duplicate-loop: recovery request never replays the streamed tail",
				!replayBody.includes(JSON.stringify(lastParagraph).slice(1, -1)),
				`tailPresent=${replayBody.includes(JSON.stringify(lastParagraph).slice(1, -1))}`,
			);
			checks.ok(
				"ttsr-near-duplicate-loop: collapse-repetition system-interrupt injected into the recovery request",
				replayBody.includes('rule=\\"collapse-repetition\\"'),
				`interruptPresent=${replayBody.includes("collapse-repetition")}`,
			);
		} else {
			checks.ok(
				"ttsr-leak: leaked control tokens absent from retry request",
				!replayBody.includes(CTRL_SEP),
				`sepPresent=${replayBody.includes(CTRL_SEP)}`,
			);
		}
		checks.ok(`${scenarioName}: recovery answer returned`, output.includes(finalMarker), `marker=${finalMarker}`);
		guard.assertUnchanged();
		if (evidenceSlug) writeTtsrEvidence(evidenceSlug, scenarioName, result, server);
	} finally {
		await server.stop();
		box.cleanup();
	}
	process.exit(checks.finish() ? 0 : 1);
}
