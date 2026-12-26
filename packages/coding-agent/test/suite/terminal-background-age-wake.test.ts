// senpi#9759: the age notice of a still-running background session (senpi#6201) wakes a session nothing else wakes. While a
// monitor or an armed goal timer is about to wake it anyway, the notice is recorded without a turn of its own and rides
// on whatever turn comes next. The session, the terminal extension and the commands are real; the clock is vitest's.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerTerminalExtension } from "../../src/core/extensions/builtin/terminal/extension.ts";
import type { ExtensionAPI, ExtensionFactory } from "../../src/core/extensions/types.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness, getUserTexts, type Harness } from "./harness.ts";

const MINUTE = 60_000;
const AGE_10 =
	"<system-reminder>Background terminal session bash_1 (long job: tail -f /dev/null) has been running for 10 minutes. " +
	'Nothing stops it automatically; stop it now with kill_bash({ bash_id: "bash_1" }) if it is no longer needed.</system-reminder>';
const LOST_WAKE =
	"<system-reminder>Still running in the background: bash_1 (see the notice above). " +
	"No monitor or goal timer is left to wake this session.</system-reminder>";

/** Prints one line when the test writes to its socket, then keeps running: a watch that fires exactly on demand. */
const FIRES_ON_DEMAND = `const socket = require("node:net").connect(Number(process.argv[2]), "127.0.0.1");
socket.on("data", (data) => process.stdout.write(data.toString() + "\\n"));
`;

const cleanups: Array<() => void | Promise<void>> = [];

beforeEach(() => {
	initTheme("dark");
	vi.stubEnv("SENPI_PTY_FORCE_PIPE", "1");
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
});

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

async function listen(): Promise<{ port: number; connected: Promise<Socket> }> {
	const server = createServer();
	const connected = new Promise<Socket>((resolve) => server.once("connection", resolve));
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(async () => {
		const closed = new Promise<void>((resolve) => server.close(() => resolve()));
		(await connected).destroy();
		await closed;
	});
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("loopback server has no port");
	return { port: address.port, connected };
}

/** Builds the extensions anew on a reload, as the real loader does. */
async function reloadingLoader(cwd: string, factories: ExtensionFactory[]) {
	let extensions = await createTestExtensionsResult(factories, cwd);
	return {
		...createTestResourceLoader(),
		getExtensions: () => extensions,
		reload: async () => {
			extensions = await createTestExtensionsResult(factories, cwd);
		},
	};
}

async function idleSession(bash: Record<string, unknown> = {}) {
	const dir = mkdtempSync(join(tmpdir(), "senpi-age-wake-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	let pi: ExtensionAPI | undefined;
	const probe: ExtensionFactory = (api) => {
		pi = api;
		api.events?.on("test:continue", () =>
			api.sendMessage(
				{ customType: "goal-continuation", content: "continue", display: false },
				{ triggerTurn: true },
			),
		);
		api.registerTool({
			name: "ten_minutes",
			label: "Ten minutes",
			description: "Runs for ten minutes",
			parameters: Type.Object({}),
			execute: async () => {
				await vi.advanceTimersByTimeAsync(10 * MINUTE);
				return { content: [{ type: "text", text: "done" }], details: {} };
			},
		});
	};
	const harness: Harness = await createHarness({
		cwd: dir,
		resourceLoader: await reloadingLoader(dir, [registerTerminalExtension, probe]),
	});
	cleanups.push(async () => {
		await harness.session.executeTool("kill_bash", { all: true });
		harness.cleanup();
	});
	await harness.session.bindExtensions({ mode: "tui" });
	harness.setResponses([
		fauxAssistantMessage(
			fauxToolCall("bash", {
				command: "tail -f /dev/null",
				description: "long job",
				run_in_background: true,
				...bash,
			}),
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage("started"),
	]);
	await harness.session.prompt("start the job");

	const requests: string[] = [];
	const answer = (context: TranscriptContext) => {
		requests.push(JSON.stringify(context.messages));
		return fauxAssistantMessage("noted");
	};
	harness.setResponses([answer, answer, answer]);
	return {
		dir,
		harness,
		answer,
		requests,
		emit: (name: string, data: unknown) => pi?.events?.emit(name, data),
		advance: async (minutes: number) => {
			await vi.advanceTimersByTimeAsync(minutes * MINUTE);
			await harness.session.waitForSettledSessionWork();
		},
		notices: () =>
			harness.session.messages.flatMap((message) =>
				message.role === "custom" && typeof message.content === "string" ? [message.content] : [],
			),
	};
}

async function watch(harness: Harness, command: string): Promise<void> {
	const result = await harness.session.executeTool("monitor", {
		description: "watch",
		command,
		timeout_ms: 60 * MINUTE,
	});
	expect(result.details).toMatchObject({ monitor_id: expect.any(String) });
}

describe.skipIf(process.platform === "win32")("background age notice and the turns it starts", () => {
	it("wakes a session that nothing else will wake at 10 minutes", async () => {
		const { advance, requests, notices } = await idleSession();
		await advance(9);
		expect(requests).toHaveLength(0);
		await advance(1);
		expect(notices()).toEqual([AGE_10]);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain(JSON.stringify(AGE_10));
	});

	it("starts no turn while a monitor is live, and rides on the turn the monitor starts", async () => {
		const { dir, harness, advance, requests, notices } = await idleSession();
		const script = join(dir, "fires.cjs");
		writeFileSync(script, FIRES_ON_DEMAND);
		const { port, connected } = await listen();
		await watch(harness, `"${process.execPath}" "${script}" ${port}`);
		const socket = await connected;

		await advance(10);
		expect(requests).toHaveLength(0);
		expect(notices()).toEqual([AGE_10]);

		const turnEnded = new Promise<void>((resolve) => {
			const stop = harness.session.subscribe((event) => {
				if (event.type !== "agent_end") return;
				stop();
				resolve();
			});
		});
		socket.write("DEPLOYED");
		await turnEnded;
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain(JSON.stringify(AGE_10));
		expect(requests[0]).toContain("DEPLOYED");
		expect(getUserTexts(harness)).toEqual(["start the job"]);

		await advance(30);
		expect(notices().at(-1)).toContain("has been running for 40 minutes");
		expect(requests).toHaveLength(1);
	});

	it("reaches the next request of a turn that is already running, and the notice after it starts no turn", async () => {
		const { harness, answer, advance, requests, notices } = await idleSession();
		await watch(harness, "tail -f /dev/null");
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("ten_minutes", {}), { stopReason: "toolUse" }),
			answer,
			answer,
		]);
		await harness.session.prompt("work for a while");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain(JSON.stringify(AGE_10));

		await advance(30);
		expect(notices()).toHaveLength(2);
		expect(requests).toHaveLength(1);
	});

	it("starts no turn while the goal timer is armed, and wakes again once it is not", async () => {
		const { harness, emit, advance, requests, notices } = await idleSession();
		emit("goal_continuation_timer_state", { armed: true, kind: "monitor", dueAtMs: Date.now() + 15 * MINUTE });
		await advance(10);
		expect(notices()).toEqual([AGE_10]);
		expect(requests).toHaveLength(0);

		await harness.session.prompt("status?");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain(JSON.stringify(AGE_10));

		emit("goal_continuation_timer_state", { armed: false, kind: "monitor" });
		await advance(30);
		expect(requests).toHaveLength(2);
	});

	it("wakes once when the goal timer is cancelled, and adds no second turn when it fires", async () => {
		const { emit, advance, requests, notices } = await idleSession();
		const timer = (armed: boolean) => emit("goal_continuation_timer_state", { armed, kind: "monitor" });
		timer(true);
		await advance(10);
		timer(false);
		await advance(1);
		expect(notices()).toEqual([AGE_10, LOST_WAKE]);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain(JSON.stringify(AGE_10));

		timer(true);
		await advance(29);
		expect(requests).toHaveLength(1);
		timer(false);
		emit("test:continue", undefined);
		await advance(1);
		expect(requests).toHaveLength(2);
		expect(requests[1]).toContain("has been running for 40 minutes");
	});

	it("wakes once after a reload that ended the goal timer for good", async () => {
		const { harness, emit, advance, requests, notices } = await idleSession();
		emit("goal_continuation_timer_state", { armed: true, kind: "monitor" });
		await advance(10);
		await harness.session.reload();
		await advance(1);
		expect(notices()).toEqual([AGE_10, LOST_WAKE]);
		expect(requests).toHaveLength(1);

		await advance(29);
		expect(notices().at(-1)).toContain("has been running for 40 minutes");
		expect(requests).toHaveLength(2);
	});

	it("starts no turn after a reload when the goal arms its timer again", async () => {
		const { harness, emit, advance, requests, notices } = await idleSession();
		emit("goal_continuation_timer_state", { armed: true, kind: "monitor" });
		await advance(10);
		await harness.session.reload();
		emit("goal_continuation_timer_state", { armed: true, kind: "monitor" });
		await advance(29);
		expect(notices()).toEqual([AGE_10]);
		expect(requests).toHaveLength(0);
	});

	it("starts one turn, not two, when the monitor that was live ends", async () => {
		const { dir, harness, advance, requests } = await idleSession();
		const script = join(dir, "ends.cjs");
		writeFileSync(script, `${FIRES_ON_DEMAND}socket.on("data", () => socket.destroy());\n`);
		const { port, connected } = await listen();
		await watch(harness, `"${process.execPath}" "${script}" ${port}`);
		const socket = await connected;
		await advance(10);
		expect(requests).toHaveLength(0);

		const turnEnded = new Promise<void>((resolve) => {
			const stop = harness.session.subscribe((event) => {
				if (event.type !== "agent_end") return;
				stop();
				resolve();
			});
		});
		socket.write("DEPLOYED");
		await turnEnded;
		await advance(1);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("DEPLOYED");
		expect(requests[0]).toContain(JSON.stringify(AGE_10));
	});

	it("wakes at the next notice when a silent monitor let no turn start since the last one", async () => {
		const { harness, advance, requests, notices } = await idleSession();
		await watch(harness, "tail -f /dev/null");
		await advance(39);
		expect(requests).toHaveLength(0);
		await advance(1);
		expect(notices()).toHaveLength(2);
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("has been running for 40 minutes");
	});

	it("still wakes at once for the end of the job while a monitor is live", async () => {
		const { harness, advance, requests } = await idleSession({ auto_reap_minutes: 5 });
		await watch(harness, "tail -f /dev/null");
		await advance(4);
		expect(requests).toHaveLength(0);
		const turnEnded = new Promise<void>((resolve) => {
			const stop = harness.session.subscribe((event) => {
				if (event.type !== "agent_end") return;
				stop();
				resolve();
			});
		});
		await advance(1);
		await turnEnded;
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("stopped automatically after 5 minutes");
	});
});
