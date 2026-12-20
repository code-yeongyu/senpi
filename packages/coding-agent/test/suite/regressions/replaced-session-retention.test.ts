import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import { parseArgs } from "../../../src/cli/args.ts";
import { createAgentSessionRuntime } from "../../../src/core/agent-session-runtime.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import type { ExtensionAPI } from "../../../src/index.ts";
import { createRuntimeFixture } from "../agent-session-runtime-support.ts";

const cleanups: Array<() => Promise<void> | void> = [];
const createRuntimeForTest = createRuntimeFixture(cleanups);

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

// Retention contract: a session the runtime replaced (/new, /resume, fork) is collectable once the
// replacement is live; holding it would pin its whole transcript for as long as the next one runs.
it("releases every replaced session once its replacement is live", async () => {
	const { runtime } = await createRuntimeForTest(() => {});
	const replaced: WeakRef<object>[] = [];
	for (let i = 0; i < 3; i++) {
		replaced.push(new WeakRef(runtime.session));
		expect((await runtime.newSession()).cancelled).toBe(false);
		await runtime.session.bindExtensions({});
	}
	await expectReleased(replaced);
});

// The faux provider keeps each request's options, callbacks included, for getCallLog(): that alone keeps every
// prompting session reachable. This provider answers without keeping anything from the request.
function registerUnloggedProvider(pi: ExtensionAPI): void {
	pi.registerProvider("unlogged", {
		baseUrl: "http://unlogged.invalid",
		apiKey: "unlogged-key",
		api: "unlogged-api",
		models: [
			{
				id: "unlogged-1",
				name: "unlogged-1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 128000,
				maxTokens: 4096,
			},
		],
		streamSimple: () => {
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("done") });
			stream.end();
			return stream;
		},
	});
}

// A prompt points the process-wide MCP service's forms at the prompting session's context; replacing that session
// must take the binding with it, not leave the session pinned until some later session prompts.
it("releases a replaced session that prompted once its replacement is live", async () => {
	const { runtime } = await createRuntimeForTest(registerUnloggedProvider);
	const replaced: WeakRef<object>[] = [];
	for (let i = 0; i < 3; i++) {
		const model = runtime.session.modelRegistry.find("unlogged", "unlogged-1");
		if (model === undefined) throw new Error("the unlogged model is not registered");
		await runtime.session.setModel(model);
		await runtime.session.prompt("test");
		replaced.push(new WeakRef(runtime.session));
		expect((await runtime.newSession()).cancelled).toBe(false);
		await runtime.session.bindExtensions({});
	}
	await expectReleased(replaced);
});

async function expectReleased(replaced: readonly WeakRef<object>[]) {
	// WeakRef targets are kept alive through the job that created the reference.
	await new Promise<void>((resolve) => setImmediate(resolve));
	setFlagsFromString("--expose-gc");
	runInNewContext("gc")();
	expect(replaced.filter((ref) => ref.deref() !== undefined)).toHaveLength(0);
}

// Unlike newSession(), a TUI resume hands the next project's loader a trust UI made
// before the old session is replaced. Keeping that UI must not keep its old session.
it("releases the previous sessions while the resumed TUI can still ask for project trust", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "tui-resume-"));
	cleanups.push(() => rm(cwd, { recursive: true, force: true }));
	const agentDir = join(cwd, "agent");
	const parsed = parseArgs(["--offline", "--no-extensions", "--no-skills", "--no-context-files"]);
	const factory = createCliRuntimeFactory(
		{ parsed, cwd, agentDir, appMode: "interactive" },
		{ extensionFactories: [] },
	);
	const runtime = await createAgentSessionRuntime(factory, {
		cwd,
		agentDir,
		sessionManager: SessionManager.inMemory(cwd),
	});
	cleanups.push(() => runtime.dispose());
	initTheme("dark", false);
	const mode = new InteractiveMode(runtime, { terminal: new VirtualTerminal(100, 40), initialThemeSetting: "dark" });
	cleanups.push(() => mode.stop());
	await mode.init();

	const replaced: WeakRef<object>[] = [];
	for (let i = 0; i < 3; i++) {
		const id = randomUUID();
		const file = join(cwd, `${id}.jsonl`);
		const header = { type: "session", version: 3, id, cwd, timestamp: new Date(0).toISOString() };
		await writeFile(file, `${JSON.stringify(header)}\n`);
		replaced.push(new WeakRef(runtime.session));
		const result = await runtime.session.extensionRunner.createCommandContext().switchSession(file);
		expect(result.cancelled).toBe(false);
		expect(runtime.session.sessionId).toBe(id);
	}
	await expectReleased(replaced);
});
