import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createHarness, getMessageText, type Harness, type HarnessOptions } from "../harness.ts";

/**
 * A turn whose messages the session file refuses (EACCES; ENOSPC or a removed directory in the
 * field) must surface the failure to the prompt and must not leave those messages in the
 * SessionManager: the next turn's entries would otherwise chain onto parents the file never got.
 */

interface DiskEntry {
	type: string;
	id: string;
	parentId?: string | null;
}

interface LogLine {
	event: string;
	role?: string;
}

const harnesses: Harness[] = [];
const lockedFiles: string[] = [];
afterEach(() => {
	for (const file of lockedFiles.splice(0)) chmodSync(file, 0o644);
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

function diskEntries(file: string): DiskEntry[] {
	return readFileSync(file, "utf8")
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as DiskEntry)
		.filter((entry) => entry.type !== "session");
}

function loggedWriteFailures(harness: Harness): LogLine[] {
	return readFileSync(join(harness.tempDir, "agent", "logs", "session.log"), "utf8")
		.split("\n")
		.filter((line) => line.length > 0)
		.map((line) => JSON.parse(line) as LogLine)
		.filter((line) => line.event === "transcript_write_failed");
}

function lockFile(file: string): void {
	chmodSync(file, 0o444);
	lockedFiles.push(file);
}

function unlockFile(file: string): void {
	chmodSync(file, 0o644);
	lockedFiles.splice(lockedFiles.indexOf(file), 1);
}

async function persistedHarness(settings?: HarnessOptions["settings"], tools?: AgentTool[]) {
	const harness = await createHarness({ persistSession: true, extensionFactories: [], settings, tools });
	harnesses.push(harness);
	return harness;
}

function sessionFileOf(harness: Harness): string {
	const file = harness.sessionManager.getSessionFile();
	if (!file) throw new Error("test setup: persisted session has no file");
	return file;
}

/** A tool that records each run; `onRun` stands for the disk filling while it works. */
function stepTool(ran: string[], onRun: (step: string) => void = () => {}): AgentTool {
	return {
		name: "step",
		label: "Step",
		description: "Record one step",
		parameters: Type.Object({ name: Type.String() }),
		execute: async (_id, params) => {
			const { name } = params as { name: string };
			ran.push(name);
			onRun(name);
			return { content: [{ type: "text", text: `did ${name}` }], details: {} };
		},
	};
}

const callStep = (name: string) => fauxAssistantMessage([fauxToolCall("step", { name })], { stopReason: "toolUse" });

const roleAndText = (message: { role: string }) => `${message.role}:${getMessageText(message)}`;

describe("a turn whose session writes are refused", () => {
	it("rejects the prompt, keeps the refused messages out of the session, and the next turn chains onto the file", async () => {
		// Given a persisted session whose first turn reached the file
		const harness = await persistedHarness();
		harness.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("refused reply"),
			fauxAssistantMessage("third reply"),
		]);
		await harness.session.prompt("first");
		const file = sessionFileOf(harness);
		const lastWritten = harness.sessionManager.getLeafId();

		// When the second turn runs while the file is read-only
		lockFile(file);
		const refused = await harness.session.prompt("second").then(
			() => undefined,
			(error: unknown) => error,
		);
		unlockFile(file);
		// And a third turn runs once the file is writable again
		await harness.session.prompt("third");

		// Then the second prompt reported the refused write and the session is idle again
		expect(refused).toMatchObject({ code: "EACCES" });
		expect(harness.session.isStreaming).toBe(false);
		// And every refused message was published to listeners and logged with its role
		expect(harness.eventsOfType("transcript_write_failed").map((event) => event.role)).toEqual(["user", "assistant"]);
		expect(harness.eventsOfType("transcript_write_failed")[0]?.errorMessage).toContain("EACCES");
		expect(loggedWriteFailures(harness).map((line) => line.role)).toEqual(["user", "assistant"]);
		// And the third turn's user message is a child of the last entry the file received
		const onDisk = diskEntries(file);
		const thirdUser = onDisk.find((entry) => entry.parentId === lastWritten);
		expect(thirdUser).toBeDefined();
		// And every parent named in the file is in the file, with memory matching it exactly
		const diskIds = new Set(onDisk.map((entry) => entry.id));
		expect(onDisk.filter((entry) => entry.parentId && !diskIds.has(entry.parentId))).toEqual([]);
		expect((await harness.sessionManager.getEntries()).map((entry) => entry.id)).toEqual(
			onDisk.map((entry) => entry.id),
		);
	});

	it("sends the next turn the model context a reload of the file shows", async () => {
		// Given a persisted session whose second turn the file refused
		const harness = await persistedHarness();
		harness.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("refused reply"),
			fauxAssistantMessage("third reply"),
		]);
		await harness.session.prompt("first");
		const file = sessionFileOf(harness);
		lockFile(file);
		await harness.session.prompt("second").catch(() => undefined);
		unlockFile(file);
		const reloaded = (await SessionManager.open(file).buildSessionContext()).messages.map(roleAndText);

		// When the next turn runs
		await harness.session.prompt("third");

		// Then the model saw the reloaded conversation plus the new prompt, without the refused turn
		const sent = harness.faux.getCallLog().at(-1)?.context.messages.map(roleAndText);
		expect(reloaded).toEqual(["user:first", "assistant:first reply"]);
		expect(sent).toEqual([...reloaded, "user:third"]);
	});

	it("starts no further tool once a tool result was refused, and asks the model nothing more", async () => {
		// Given a run whose first tool fills the disk while it works
		const ran: string[] = [];
		let file = "";
		const tool = stepTool(ran, (step) => {
			if (step === "one") lockFile(file);
		});
		const harness = await persistedHarness(undefined, [tool]);
		harness.setResponses([
			fauxAssistantMessage("warm"),
			callStep("one"),
			callStep("two"),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("first");
		file = sessionFileOf(harness);

		// When the run goes on
		const refused = await harness.session.prompt("do both steps").then(
			() => undefined,
			(error: unknown) => error,
		);
		unlockFile(file);

		// Then only the first step ran, the model was not asked for a second one, and the prompt says why
		expect(ran).toEqual(["one"]);
		expect(harness.faux.state.callCount).toBe(2);
		expect(refused).toMatchObject({ code: "EACCES" });
		// And a reload knows the step was called, so it is not taken for one that never started
		const reloaded = (await SessionManager.open(file).buildSessionContext()).messages;
		expect(JSON.stringify(reloaded)).toContain('"name":"one"');
	});

	it("does not run a tool whose call was refused, and runs tools again once a turn can be saved", async () => {
		// Given a session file that turns read-only while the model answers with a tool call
		const ran: string[] = [];
		let file = "";
		const harness = await persistedHarness(undefined, [stepTool(ran)]);
		harness.setResponses([
			fauxAssistantMessage("warm"),
			() => {
				lockFile(file);
				return callStep("unsaved");
			},
			callStep("saved"),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("first");
		file = sessionFileOf(harness);

		// When the call cannot be written, and the person asks again once it can
		await harness.session.prompt("second").catch(() => undefined);
		expect(ran).toEqual([]);
		unlockFile(file);
		await harness.session.prompt("third");

		// Then only the call that was written ran
		expect(ran).toEqual(["saved"]);
	});

	it("runs a tool for an extension while idle, after a run that could not be saved", async () => {
		// Given a session whose last run was refused by the file
		const ran: string[] = [];
		const harness = await persistedHarness(undefined, [stepTool(ran)]);
		harness.setResponses([fauxAssistantMessage("warm"), fauxAssistantMessage("refused")]);
		await harness.session.prompt("first");
		const file = sessionFileOf(harness);
		lockFile(file);
		await harness.session.prompt("second").catch(() => undefined);
		unlockFile(file);

		// When an extension runs a tool with no new prompt before it
		await harness.session.executeTool("step", { name: "idle" });

		// Then it ran
		expect(ran).toEqual(["idle"]);
	});

	it("delivers a message queued during the refused run once, and tools run again", async () => {
		// Given a message queued while the first tool works, and a file that comes back after its result was refused
		const ran: string[] = [];
		let file = "";
		const tool = stepTool(ran, (step) => {
			if (step !== "one") return;
			lockFile(file);
			void harness.session.steer("look at this");
		});
		const harness = await persistedHarness(undefined, [tool]);
		harness.setResponses([
			fauxAssistantMessage("warm"),
			callStep("one"),
			callStep("after"),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("first");
		file = sessionFileOf(harness);
		harness.session.subscribe((event) => {
			if (event.type === "transcript_write_failed" && event.role === "toolResult") unlockFile(file);
		});

		// When the run ends on the refused result
		await harness.session.prompt("do it").catch(() => undefined);
		await harness.session.waitForSettledSessionWork();

		// Then the queued message reached the model once and its tool call ran
		const sent = harness.faux.getCallLog().at(-1)?.context.messages.map(roleAndText) ?? [];
		expect(sent.filter((line) => line === "user:look at this")).toHaveLength(1);
		expect(ran).toEqual(["one", "after"]);
	});

	it("asks for a queued message once while the file stays refused, and never for the ended task again", async () => {
		// Given a follow-up queued while the first tool works, and a file that does not come back
		const ran: string[] = [];
		let file = "";
		const tool = stepTool(ran, () => {
			lockFile(file);
			void harness.session.followUp("and then this");
		});
		const harness = await persistedHarness(undefined, [tool]);
		harness.setResponses([fauxAssistantMessage("warm"), ...["one", "two", "three", "four", "five"].map(callStep)]);
		await harness.session.prompt("first");
		file = sessionFileOf(harness);

		// When the run ends on the refused result
		await harness.session.prompt("do it").catch(() => undefined);
		await harness.session.waitForSettledSessionWork();

		// Then one more request carried the follow-up, its unsaved call did not run, and that was all
		expect(harness.faux.state.callCount).toBe(3);
		const sent = harness.faux.getCallLog().at(-1)?.context.messages.map(roleAndText) ?? [];
		expect(sent.at(-1)).toBe("user:and then this");
		expect(ran).toEqual(["one"]);
	});

	it("runs the tools of a message queued behind a refused text reply, once the file is back", async () => {
		// Given a follow-up queued while a plain reply is refused
		const ran: string[] = [];
		let file = "";
		const harness = await persistedHarness(undefined, [stepTool(ran)]);
		harness.setResponses([
			fauxAssistantMessage("warm"),
			() => {
				lockFile(file);
				void harness.session.followUp("now do it");
				return fauxAssistantMessage("refused text");
			},
			callStep("queued"),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("first");
		file = sessionFileOf(harness);
		harness.session.subscribe((event) => {
			if (event.type === "transcript_write_failed" && event.role === "assistant") unlockFile(file);
		});

		// When the run goes on with the follow-up
		await harness.session.prompt("second").catch(() => undefined);
		await harness.session.waitForSettledSessionWork();

		// Then its tool ran: no step was missing from the file
		expect(ran).toEqual(["queued"]);
	});

	it("runs a tool that an extension starts when the refused run ends", async () => {
		// Given an extension that starts a tool at the end of the run; it cannot wait for it there, the call waits its turn
		const ran: string[] = [];
		let file = "";
		const started = Promise.withResolvers<unknown>();
		const harness = await createHarness({
			persistSession: true,
			tools: [
				stepTool(ran, (step) => {
					if (step === "one") lockFile(file);
				}),
			],
			extensionFactories: [
				(pi) => {
					pi.on("agent_end", () => {
						if (ran.length === 1) started.resolve(pi.executeTool("step", { name: "at the end" }));
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([fauxAssistantMessage("warm"), callStep("one"), callStep("two")]);
		await harness.session.prompt("first");
		file = sessionFileOf(harness);

		// When the result of the run's only step is refused
		await harness.session.prompt("second").catch(() => undefined);
		await started.promise;

		// Then the extension's tool ran and the model's next one did not
		expect(ran).toEqual(["one", "at the end"]);
	});

	it("reports a continuation run's refused writes as a continuation error", async () => {
		// Given a persisted session with automatic retries
		const harness = await persistedHarness({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } });
		harness.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out." }),
			fauxAssistantMessage("retried reply"),
		]);
		await harness.session.prompt("first");
		const file = sessionFileOf(harness);
		const continuationError = new Promise<string>((resolve) => {
			harness.session.subscribe((event) => {
				if (event.type === "continuation_error") resolve(event.errorMessage);
			});
		});
		// And the file turns read-only once the failed attempt is recorded and the retry starts
		harness.session.subscribe((event) => {
			if (event.type === "auto_retry_start") lockFile(file);
		});

		// When the prompt's retry continuation replies
		await harness.session.prompt("second");

		// Then the continuation reports the reply the file refused
		expect(await continuationError).toContain("EACCES");
		expect(harness.eventsOfType("transcript_write_failed").map((event) => event.role)).toEqual(["assistant"]);
	});

	it("reports once, as a continuation error, a retry that also loses its writes after the prompt's refusal", async () => {
		// Given a persisted session with automatic retries whose file turns read-only before the next prompt
		const harness = await persistedHarness({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 0 } });
		harness.setResponses([
			fauxAssistantMessage("first reply"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "Request timed out." }),
			fauxAssistantMessage("retried reply"),
		]);
		await harness.session.prompt("first");
		lockFile(sessionFileOf(harness));

		// When the prompt's writes are refused and its scheduled retry's reply is refused too
		const refused = await harness.session.prompt("second").then(
			() => undefined,
			(error: unknown) => error,
		);
		await harness.session.waitForSettledSessionWork();

		// Then the prompt reported its own refusal and the retry run reported its loss exactly once
		expect(refused).toMatchObject({ code: "EACCES" });
		expect(harness.faux.state.callCount).toBe(3);
		const continuationErrors = harness.eventsOfType("continuation_error").map((event) => event.errorMessage);
		expect(continuationErrors).toHaveLength(1);
		expect(continuationErrors[0]).toContain("EACCES");
	});
});
