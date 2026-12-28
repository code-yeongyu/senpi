// A foreground command that outlived its killed engine is named before the model can start it a second time, whatever
// continues the session.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { SESSION_SPAWNS_DIR } from "../../../src/core/session-spawn-attestation.ts";
import { recordExactStart } from "../../../src/utils/process-start-identity.ts";
import { createHarness, getMessageText, type Harness } from "../harness.ts";
import { cleanupKilledMidRun, continuedStart, engineStarted, killedMidRun } from "./7020-killed-mid-run-support.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	cleanupKilledMidRun();
});

/** A command of the session that still runs although the engine that started it is gone; returns what must be said. */
async function survivingCommand(base: Harness): Promise<string> {
	const command = spawn("sleep", ["60"], { stdio: "ignore" });
	await once(command, "spawn");
	const pid = command.pid ?? 0;
	cleanups.push(() => command.kill("SIGKILL"));
	const spawns = join(base.tempDir, "agent", SESSION_SPAWNS_DIR);
	mkdirSync(spawns, { recursive: true });
	writeFileSync(
		join(spawns, `${pid}.json`),
		JSON.stringify({
			version: 1,
			pid,
			startedAtMs: 1,
			bootId: null,
			sessionId: base.sessionManager.getSessionId(),
			hostPid: process.pid,
			hostStartedAtMs: 1,
			...recordExactStart(pid),
			foreground: { command: "make deploy", hostExactStart: "an engine that is gone" },
		}),
	);
	return `STILL RUNNING (pid ${pid}): "make deploy"`;
}

/** Reopens the file; `requests` holds the texts of every model request. */
async function reopen(base: Harness, file: string, continued: boolean) {
	const h = await createHarness({
		siblingOf: base,
		sessionManager: SessionManager.open(file),
		restoreSessionContext: true,
		sessionStartEvent: continued ? { ...continuedStart } : { type: "session_start", reason: "resume" },
	});
	cleanups.push(h.cleanup);
	h.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
	const requests: string[] = [];
	const asked = Promise.withResolvers<void>();
	const stream = h.session.agent.streamFunction;
	h.session.agent.streamFunction = (...args) => {
		requests.push(args[1].messages.map(getMessageText).join("\n"));
		asked.resolve();
		return stream(...args);
	};
	await h.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
	return { session: h.session, requests, asked: asked.promise };
}

const continuations: Array<[string, boolean, (session: AgentSession) => Promise<unknown>]> = [
	["a Resume", false, (session) => session.resumeSession()],
	[
		"a Stop and then a Resume",
		false,
		async (session) => {
			await session.stop();
			await session.resumeSession();
		},
	],
	["a bare dot", false, (session) => session.prompt(".")],
	["an ordinary message", false, (session) => session.prompt("How far is it?")],
	["the next host by itself", true, async () => {}],
];

describe.skipIf(process.platform !== "linux")("a command that outlived its engine", () => {
	it.each(continuations)("is named in the first request after %s, once", async (_name, continued, go) => {
		const { base, file } = await killedMidRun(engineStarted);
		const warning = await survivingCommand(base);
		const { session, requests, asked } = await reopen(base, file, continued);

		await go(session);
		await asked;
		await session.waitForIdle();

		expect(requests[0]).toContain(warning);
		expect(requests[0]?.split("STILL RUNNING")).toHaveLength(2);
	});

	it("is not said again when the session is opened once more", async () => {
		const { base, file } = await killedMidRun(engineStarted);
		await survivingCommand(base);
		const first = await reopen(base, file, false);
		first.session.dispose();
		const { session, requests } = await reopen(base, file, false);
		await session.prompt("How far is it?");
		expect(requests[0]?.split("STILL RUNNING")).toHaveLength(2);
	});
});

it("adds nothing to an interrupted session without such a command", async () => {
	const { base, file } = await killedMidRun(engineStarted);
	const { session, requests } = await reopen(base, file, false);
	await session.prompt("How far is it?");
	expect(requests[0]).not.toContain("STILL RUNNING");
	expect(session.messages.some((message) => message.role === "toolResult")).toBe(false);
});
