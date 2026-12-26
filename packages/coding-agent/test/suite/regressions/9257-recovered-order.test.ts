import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { Type } from "typebox";
import { afterEach, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { getMessageText, type Harness } from "../harness.ts";
import { createBoundLifecycleHarness, runToAgentIdle } from "../lifecycle-test-harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0).reverse()) harness.cleanup();
});

const openTicket = (session: Harness["session"], name: string): string =>
	session.workObligations.open(`task:${name}`, "children").transfer(`omo-wake-queue:${name}`).ticket();

const toolUseResponse = () =>
	fauxAssistantMessage([{ ...fauxToolCall("echo", { value: "tool-input" }), id: "call-9257" }], {
		stopReason: "toolUse",
	});

it("persists hidden environment context before a recovered ticketed delivery", async () => {
	const harness = await createBoundLifecycleHarness({ environmentContext: true, persistSession: true });
	harnesses.push(harness);
	harness.setResponses([fauxAssistantMessage("done")]);
	const ticket = openTicket(harness.session, "test");

	await runToAgentIdle(harness, () =>
		harness.session.sendCustomMessage(
			{ customType: "senpi-task.completion", content: "delivery", display: false },
			{ triggerTurn: true, ticket },
		),
	);

	const entries = await harness.sessionManager.getEntries();
	const customTypes = entries.filter((entry) => entry.type === "custom_message").map((entry) => entry.customType);
	expect(customTypes.slice(-2)).toEqual(["environment-context", "senpi-task.completion"]);

	const providerText = (harness.faux.getCallLog()[0]?.context.messages ?? []).map(getMessageText).join("\n");
	expect(providerText).toContain("<environment_context>");
	expect(providerText).toContain("delivery");

	const sessionFile = harness.sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("persisted harness has no session file");
	const reopened = await SessionManager.open(sessionFile).buildSessionContext();
	const reopenedTypes = reopened.messages
		.filter((message) => message.role === "custom")
		.map((message) => message.customType);
	expect(reopenedTypes.slice(-2)).toEqual(["environment-context", "senpi-task.completion"]);
});

const echo: AgentTool = {
	name: "echo",
	label: "Echo",
	description: "Echo the arguments back",
	parameters: Type.Object({ value: Type.String() }),
	execute: async (_id, params) => ({
		content: [{ type: "text", text: String((params as { value: string }).value) }],
		details: {},
	}),
};

const macrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const persistedMixedSequence = (entries: Awaited<ReturnType<Harness["sessionManager"]["getEntries"]>>): string[] =>
	entries
		.filter(
			(entry) =>
				(entry.type === "message" && (entry.message.role === "user" || entry.message.role === "toolResult")) ||
				(entry.type === "custom_message" && entry.customType === "senpi-task.mixed"),
		)
		.map((entry) => {
			if (entry.type === "custom_message") return `custom:${entry.customType}`;
			if (entry.type !== "message") throw new Error("unexpected entry");
			return `${entry.message.role}:${getMessageText(entry.message)}`;
		});

const reopenedRoleSequence = async (harness: Harness): Promise<string[]> => {
	const sessionFile = harness.sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("persisted harness has no session file");
	const reopened = await SessionManager.open(sessionFile).buildSessionContext();
	return reopened.messages
		.filter((message) => message.role === "user" || message.role === "toolResult" || message.role === "custom")
		.map((message) =>
			message.role === "custom" ? `custom:${message.customType}` : `${message.role}:${getMessageText(message)}`,
		);
};

const providerCallSequences = (harness: Harness): string[][] =>
	harness.faux.getCallLog().map((call) =>
		call.context.messages.map((message) => {
			if (message.role === "user" || message.role === "toolResult") {
				return `${message.role}:${getMessageText(message)}`;
			}
			return message.role;
		}),
	);

const createMixedBatchHarness = async (holdTool: boolean) => {
	let activeSession: Harness["session"] | undefined;
	let mixedTicket: string | undefined;
	const toolStarted = Promise.withResolvers<void>();
	const toolReleased = Promise.withResolvers<void>();
	const mixedEcho: AgentTool = {
		...echo,
		execute: async (_id, params) => {
			if (!activeSession || !mixedTicket) throw new Error("mixed batch was not initialized");
			activeSession.setSteeringMode("all");
			await activeSession.steer("user steer");
			await activeSession.sendCustomMessage(
				{ customType: "senpi-task.mixed", content: "mixed delivery", display: false },
				{ triggerTurn: true, deliverAs: "steer", ticket: mixedTicket },
			);
			if (holdTool) {
				toolStarted.resolve();
				await toolReleased.promise;
			}
			return {
				content: [{ type: "text", text: String((params as { value: string }).value) }],
				details: {},
			};
		},
	};
	const harness = await createBoundLifecycleHarness({ persistSession: true, tools: [mixedEcho] });
	harnesses.push(harness);
	activeSession = harness.session;
	mixedTicket = openTicket(activeSession, "mixed");
	return { harness, session: activeSession, toolStarted: toolStarted.promise, releaseTool: toolReleased.resolve };
};

it("keeps mixed pending message roles ordered across two live ticket admissions", async () => {
	const harness = await createBoundLifecycleHarness({
		persistSession: true,
		tools: [echo],
		extensionFactories: [
			(pi) => {
				pi.on("message_end", async () => {
					for (let index = 0; index < 4; index++) await macrotask();
				});
			},
		],
	});
	harnesses.push(harness);
	harness.setResponses([toolUseResponse(), fauxAssistantMessage("first reply"), fauxAssistantMessage("second reply")]);

	const firstTicket = openTicket(harness.session, "first");
	const secondTicket = openTicket(harness.session, "second");
	let firstAdmission: Promise<void> | undefined;
	const unsubscribe = harness.session.subscribe((event) => {
		if (event.type !== "message_end" || event.message.role !== "toolResult" || firstAdmission !== undefined) return;
		firstAdmission = harness.session.sendCustomMessage(
			{ customType: "senpi-task.first", content: "first delivery", display: false },
			{ triggerTurn: true, ticket: firstTicket },
		);
	});
	try {
		await harness.session.prompt("user prompt");
		await firstAdmission;
		await harness.session.sendCustomMessage(
			{ customType: "senpi-task.second", content: "second delivery", display: false },
			{ triggerTurn: true, ticket: secondTicket },
		);
		await runToAgentIdle(harness, async () => {});
	} finally {
		unsubscribe();
	}

	const sequence = (await harness.sessionManager.getEntries())
		.filter(
			(entry) =>
				entry.type === "message" ||
				(entry.type === "custom_message" &&
					(entry.customType === "senpi-task.first" || entry.customType === "senpi-task.second")),
		)
		.map((entry) => {
			if (entry.type === "custom_message") return entry.customType;
			if (entry.type !== "message") return entry.type;
			if (entry.message.role === "user" || entry.message.role === "toolResult") {
				return `${entry.message.role}:${getMessageText(entry.message)}`;
			}
			return entry.message.role;
		});
	expect(sequence).toEqual([
		"user:user prompt",
		"assistant",
		"toolResult:tool-input",
		"senpi-task.first",
		"assistant",
		"senpi-task.second",
		"assistant",
	]);
	expect(providerCallSequences(harness)).toEqual([
		["user:user prompt"],
		["user:user prompt", "assistant", "toolResult:tool-input", "user:first delivery"],
		[
			"user:user prompt",
			"assistant",
			"toolResult:tool-input",
			"user:first delivery",
			"assistant",
			"user:second delivery",
		],
	]);
	expect(await reopenedRoleSequence(harness)).toEqual([
		"user:user prompt",
		"toolResult:tool-input",
		"custom:senpi-task.first",
		"custom:senpi-task.second",
	]);
});

it("keeps a mixed pending user and ticketed custom batch ordered on disk", async () => {
	const { harness, session } = await createMixedBatchHarness(false);
	harness.setResponses([toolUseResponse(), fauxAssistantMessage("reply")]);

	await runToAgentIdle(harness, () => session.prompt("user prompt"));
	const expectedSequence = ["user:user prompt", "toolResult:tool-input", "user:user steer", "custom:senpi-task.mixed"];
	expect(persistedMixedSequence(await harness.sessionManager.getEntries())).toEqual(expectedSequence);
	expect(providerCallSequences(harness)).toEqual([
		["user:user prompt"],
		["user:user prompt", "assistant", "toolResult:tool-input", "user:user steer", "user:mixed delivery"],
	]);
	expect(await reopenedRoleSequence(harness)).toEqual(expectedSequence);
});

it("preserves mixed batch order after abort and recovery without duplicates", async () => {
	const { harness, session, toolStarted, releaseTool } = await createMixedBatchHarness(true);
	harness.setResponses([toolUseResponse(), fauxAssistantMessage("recovered")]);

	const promptPromise = session.prompt("user prompt");
	await toolStarted;
	const abortPromise = session.abort();
	const recoveryPromise = session.prompt("recovery", { streamingBehavior: "steer" });
	releaseTool();
	await Promise.all([promptPromise, abortPromise, recoveryPromise]);

	// Intended post-abort contract: abort() leaves queued steering parked for the next person turn (senpi#3864),
	// and _prompt() awaits _userAbortPromise before starting a fresh runAgentLoop that emits "recovery" before
	// runLoop drains the parked steering batch ("user steer", then "senpi-task.mixed").
	const expectedSequence = [
		"user:user prompt",
		"toolResult:Tool execution aborted",
		"user:recovery",
		"user:user steer",
		"custom:senpi-task.mixed",
	];
	expect(persistedMixedSequence(await harness.sessionManager.getEntries())).toEqual(expectedSequence);
	expect(providerCallSequences(harness)).toEqual([
		["user:user prompt"],
		[
			"user:user prompt",
			"assistant",
			"toolResult:Tool execution aborted",
			"user:recovery",
			"user:user steer",
			"user:mixed delivery",
		],
	]);
	expect(await reopenedRoleSequence(harness)).toEqual(expectedSequence);
});
