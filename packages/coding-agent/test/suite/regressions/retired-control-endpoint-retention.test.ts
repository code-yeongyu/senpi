/**
 * A control endpoint belongs to the extension generation that registered it (senpi#3246), and its `drain` closes over
 * that generation. Retention contract: once a reload retired the generation and its endpoint was torn down, nothing
 * the endpoint or the terminal's control host installed keeps the generation reachable. Otherwise every reload of a
 * terminal with a registered endpoint pins one more extension runtime for as long as the terminal runs.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { parseArgs } from "../../../src/cli/args.ts";
import { type AgentSessionRuntime, createAgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import type {
	ExtensionCommandContext,
	ExtensionFactory,
	SessionControlRegistration,
	SessionStartEvent,
} from "../../../src/core/extensions/types.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { ControlClient } from "../../mcp/fixtures/presenter-terminal.ts";

const cleanups: Array<() => Promise<unknown> | unknown> = [];

beforeAll(() => initTheme("dark", false));

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

interface Registrant {
	readonly factory: ExtensionFactory;
	latestRegistration(): Promise<SessionControlRegistration | undefined>;
}

/** Shaped like the production registrant: session_start registers, session_shutdown disposes what it registered. */
function registrant(inboxDir: string, registers: (reason: SessionStartEvent["reason"]) => boolean): Registrant {
	let latest: Promise<SessionControlRegistration | undefined> = Promise.resolve(undefined);
	const factory: ExtensionFactory = (pi) => {
		let registration: SessionControlRegistration | undefined;
		pi.on("session_start", (event) => {
			latest = registers(event.reason)
				? pi.session.registerControlEndpoint({ inboxDir, drain: () => undefined }).then((answer) => {
						registration = answer;
						return answer;
					})
				: Promise.resolve(undefined);
		});
		pi.on("session_shutdown", async () => {
			if (registration?.status === "registered") await registration.dispose();
		});
	};
	return { factory, latestRegistration: () => latest };
}

async function terminal(registers: (reason: SessionStartEvent["reason"]) => boolean) {
	const cwd = await mkdtemp(join(tmpdir(), "tui-endpoint-"));
	cleanups.push(() => rm(cwd, { recursive: true, force: true }));
	const endpoint = registrant(join(cwd, "inbox"), registers);
	const agentDir = join(cwd, "agent");
	const parsed = parseArgs(["--offline", "--no-extensions", "--no-skills", "--no-context-files"]);
	const runtime = await createAgentSessionRuntime(
		createCliRuntimeFactory(
			{ parsed, cwd, agentDir, appMode: "interactive" },
			{ extensionFactories: [endpoint.factory] },
		),
		{ cwd, agentDir, sessionManager: SessionManager.inMemory(cwd) },
	);
	cleanups.push(() => runtime.dispose());
	const mode = new InteractiveMode(runtime, { terminal: new VirtualTerminal(100, 40), initialThemeSetting: "dark" });
	cleanups.push(() => mode.stop());
	await mode.init();
	return { runtime, endpoint };
}

async function retire(
	runtime: AgentSessionRuntime,
	command: (context: ExtensionCommandContext) => Promise<unknown>,
): Promise<WeakRef<object>> {
	const generation = new WeakRef(runtime.session.extensionRunner);
	await command(runtime.session.extensionRunner.createCommandContext());
	return generation;
}

/** Answers only the socket, so no caller frame holds the registration of a generation it is about to retire. */
async function registeredSocket(endpoint: Registrant): Promise<string> {
	const registration = await endpoint.latestRegistration();
	if (registration?.status !== "registered") throw new Error(`no endpoint: ${JSON.stringify(registration)}`);
	return registration.socket;
}

async function attachClient(socket: string, sessionId: string): Promise<void> {
	const client = await ControlClient.open(socket);
	cleanups.push(() => client.close());
	const attached = await client.request({ type: "attach_session", sessionId, durableSessionId: sessionId });
	if (attached.success !== true) throw new Error(`attach_session refused: ${JSON.stringify(attached)}`);
}

async function survivors(retired: readonly WeakRef<object>[]): Promise<number[]> {
	// A WeakRef target is kept alive through the job that created the reference.
	await new Promise<void>((resolve) => setImmediate(resolve));
	setFlagsFromString("--expose-gc");
	runInNewContext("gc")();
	return retired.flatMap((generation, index) => (generation.deref() === undefined ? [] : [index]));
}

const LATER_LOOKS = 20;

/** The first look decides. Only a red one looks again, to say whether something held a generation late or for good (#9807). */
async function expectReleased(retired: readonly WeakRef<object>[]): Promise<void> {
	const kept = await survivors(retired);
	let left = kept;
	let looks = 0;
	while (left.length > 0 && looks < LATER_LOOKS) {
		left = await survivors(retired);
		looks++;
	}
	const later =
		left.length === 0
			? `released ${looks} event-loop turns later: a teardown was still at work`
			: `${JSON.stringify(left)} still held after ${looks} more event-loop turns: something keeps them`;
	expect(kept, later).toEqual([]);
}

describe.skipIf(process.platform === "win32")("a terminal's retired control endpoint", () => {
	it("releases every generation /new and repeated reloads retired while each served an attached client", async () => {
		const { runtime, endpoint } = await terminal(() => true);
		await registeredSocket(endpoint);

		const retired = [await retire(runtime, (context) => context.newSession())];
		for (let reload = 0; reload < 3; reload++) {
			await attachClient(await registeredSocket(endpoint), runtime.session.sessionId);
			retired.push(await retire(runtime, (context) => context.reload()));
		}

		await registeredSocket(endpoint);
		await expectReleased(retired);
	});

	it("releases the retired generation when the reloaded one registers no endpoint", async () => {
		const { runtime, endpoint } = await terminal((reason) => reason !== "reload");
		const retired = [await retire(runtime, (context) => context.newSession())];
		await registeredSocket(endpoint);

		retired.push(await retire(runtime, (context) => context.reload()));

		expect(await endpoint.latestRegistration()).toBeUndefined();
		await expectReleased(retired);
	});

	it("releases the retired generation when its endpoint's teardown failed", async () => {
		const { runtime, endpoint } = await terminal((reason) => reason !== "reload");
		const retired = [await retire(runtime, (context) => context.newSession())];
		await registeredSocket(endpoint);
		const manager = runtime.session.sessionManager;
		const discard = manager.discardHeaderOnlyFile.bind(manager);
		let failed = false;
		manager.discardHeaderOnlyFile = async () => {
			if (failed) return discard();
			failed = true;
			throw new Error("session dir unwritable");
		};

		retired.push(await retire(runtime, (context) => context.reload()));

		expect(failed).toBe(true);
		await expectReleased(retired);
	});
});
