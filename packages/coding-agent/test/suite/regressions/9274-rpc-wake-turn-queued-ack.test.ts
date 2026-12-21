/** senpi#9274: a plain prompt admitted while a wake-like turn is starting must be acknowledged immediately. */
import { existsSync, watch } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { expect, test } from "vitest";
import { RpcClient } from "../../../src/modes/rpc/rpc-client.ts";
import { startWorkerHost } from "../rpc-worker-host-support.ts";

const fauxModule = (): string => {
	const built = fileURLToPath(new URL("../../../../ai/dist/providers/faux.js", import.meta.url));
	const source = fileURLToPath(new URL("../../../../ai/src/providers/faux.ts", import.meta.url));
	return pathToFileURL(existsSync(built) ? built : source).href;
};

const extensionSource = (): string => `import { existsSync, watch, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(fauxModule())};
const gateDir = process.env.SENPI_RPC_9274_GATE_DIR;
if (!gateDir) throw new Error("SENPI_RPC_9274_GATE_DIR is required");
const gatePhase = process.env.SENPI_RPC_9274_GATE_PHASE ?? "prestart";
const failPrestart = process.env.SENPI_RPC_9274_FAIL_PRESTART === "1";
const entered = join(gateDir, "entered");
const release = join(gateDir, "release");
const waitForRelease = () => new Promise((resolve) => {
	if (existsSync(release)) return resolve();
	const watcher = watch(gateDir, (_event, name) => {
		if (name !== "release" || !existsSync(release)) return;
		watcher.close();
		resolve();
	});
});
export default function (pi) {
	const faux = fauxProvider({ api: "faux9274", provider: "faux9274", models: [{ id: "faux-1" }] });
	faux.setResponses([
		async () => {
			if (gatePhase === "provider") {
				writeFileSync(entered, "entered");
				await waitForRelease();
			}
			return fauxAssistantMessage("wake complete");
		},
		fauxAssistantMessage("prompt complete"),
	]);
	pi.registerProvider(faux.provider);
	pi.on("before_agent_start", async () => {
		if (gatePhase !== "provider") {
			writeFileSync(entered, "entered");
			await waitForRelease();
		}
		if (failPrestart) throw new Error("synthetic wake admission failure");
	});
}`;

async function waitForFile(path: string): Promise<void> {
	if (existsSync(path)) return;
	await new Promise<void>((resolve, reject) => {
		const watcher = watch(dirname(path), (_event, name) => {
			if (name !== path.split("/").at(-1) || !existsSync(path)) return;
			watcher.close();
			resolve();
		});
		watcher.on("error", (error) => {
			watcher.close();
			reject(error);
		});
	});
}

function timeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`deadline after ${ms}ms`)), ms)),
	]);
}

function eventText(message: unknown): string {
	if (!message || typeof message !== "object") return "";
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is { type: "text"; text: string } => {
			return Boolean(part && typeof part === "object" && (part as { type?: unknown }).type === "text");
		})
		.map((part) => part.text)
		.join("");
}

// Invariant: once the real host has admitted a prompt behind a wake turn, RpcClient gets a queued disposition before the wake settles.
// Regression: a deferred wake preflight used to hold the prompt response until the wake ended, exceeding RpcClient's request deadline. Existing unit coverage did not exercise the socket host and client deadline together.
// senpi#9274
test("acknowledges a plain prompt while a triggerTurn wake is starting", async () => {
	const gateDir = await mkdtemp(join(tmpdir(), "senpi-9274-gate-"));
	await mkdir(gateDir, { recursive: true });
	const host = await startWorkerHost(extensionSource(), {
		socket: true,
		sessionRuntime: "cli-default",
		env: { SENPI_RPC_9274_GATE_DIR: gateDir },
	});
	const client = new RpcClient({
		socketPath: host.socketPath,
		provider: "faux9274",
		model: "faux-1",
		keyRoot: host.agentDir,
	});
	try {
		await client.start();
		await client.openSession({ cwd: host.cwd });

		let plainPromptExecutions = 0;
		let promptCompleted = false;
		let agentEnds = 0;
		client.onEvent((event) => {
			if (
				event.type === "message_start" &&
				event.message.role === "user" &&
				eventText(event.message) === "plain prompt"
			)
				plainPromptExecutions++;
			if (
				event.type === "message_end" &&
				event.message.role === "assistant" &&
				eventText(event.message) === "prompt complete"
			)
				promptCompleted = true;
			if (event.type === "agent_end") agentEnds++;
		});
		const wake = client.sendCustomMessage(
			{ customType: "monitor.wake", content: "wake", display: false },
			{ triggerTurn: true },
		);
		await waitForFile(join(gateDir, "entered"));

		const pendingPrompt = client.prompt("plain prompt");
		// On the pre-fix branch this promise remains pending until cleanup; consume its eventual transport error
		// so the RED run reports only the bounded acknowledgement failure.
		pendingPrompt.catch(() => {});
		const started = performance.now();
		await expect(timeout(pendingPrompt, 1_000)).resolves.toBe("queued");
		expect(performance.now() - started).toBeLessThan(1_000);

		await writeFile(join(gateDir, "release"), "release");
		await wake;
		await timeout(
			new Promise<void>((resolve) => {
				const check = () =>
					plainPromptExecutions === 1 && promptCompleted && agentEnds >= 1 ? resolve() : setTimeout(check, 10);
				check();
			}),
			5_000,
		);
		expect(plainPromptExecutions).toBe(1);
	} finally {
		await client.stop();
		await host.dispose();
		await rm(gateDir, { recursive: true, force: true });
	}
}, 120_000);

test("delivers the queued acknowledgement over stdio while a triggerTurn wake is starting", async () => {
	const gateDir = await mkdtemp(join(tmpdir(), "senpi-9274-stdio-gate-"));
	await mkdir(gateDir, { recursive: true });
	const host = await startWorkerHost(extensionSource(), {
		sessionRuntime: "cli-default",
		waitForReady: true,
		env: { SENPI_RPC_9274_GATE_DIR: gateDir },
	});
	try {
		const opened = await host.request({ type: "open_session", cwd: host.cwd });
		if (!opened.data?.sessionId) throw new Error("stdio host did not return a session id");
		const sessionId = opened.data.sessionId;
		const queued = host.wait(
			(record) => record.type === "queued" && (record as { for_request?: string }).for_request === "plain",
			1_000,
		);
		const response = host.wait((record) => record.type === "response" && record.id === "plain", 5_000);
		host.send({
			type: "send_custom_message",
			id: "wake",
			sessionId,
			customType: "monitor.wake",
			content: "wake",
			display: false,
			triggerTurn: true,
		});
		await waitForFile(join(gateDir, "entered"));

		host.send({ type: "prompt", id: "plain", sessionId, message: "plain prompt" });
		await expect(timeout(queued, 1_000)).resolves.toMatchObject({ type: "queued", for_request: "plain" });

		await writeFile(join(gateDir, "release"), "release");
		await timeout(response, 5_000);
	} finally {
		await host.dispose();
		await rm(gateDir, { recursive: true, force: true });
	}
}, 120_000);

test("queues a plain prompt during an admitted wake stream", async () => {
	const gateDir = await mkdtemp(join(tmpdir(), "senpi-9274-stream-gate-"));
	const host = await startWorkerHost(extensionSource(), {
		socket: true,
		sessionRuntime: "cli-default",
		env: { SENPI_RPC_9274_GATE_DIR: gateDir, SENPI_RPC_9274_GATE_PHASE: "provider" },
	});
	const client = new RpcClient({
		socketPath: host.socketPath,
		provider: "faux9274",
		model: "faux-1",
		keyRoot: host.agentDir,
	});
	try {
		await client.start();
		await client.openSession({ cwd: host.cwd });
		const wake = client.sendCustomMessage(
			{ customType: "monitor.wake", content: "wake", display: false },
			{ triggerTurn: true },
		);
		await waitForFile(join(gateDir, "entered"));
		const started = performance.now();
		await expect(timeout(client.prompt("plain prompt"), 1_000)).resolves.toBe("queued");
		expect(performance.now() - started).toBeLessThan(1_000);
		await writeFile(join(gateDir, "release"), "release");
		await wake;
	} finally {
		await client.stop();
		await host.dispose();
		await rm(gateDir, { recursive: true, force: true });
	}
}, 120_000);

test("drains a prompt joined to a wake that fails before starting", async () => {
	const gateDir = await mkdtemp(join(tmpdir(), "senpi-9274-fail-gate-"));
	const host = await startWorkerHost(extensionSource(), {
		socket: true,
		sessionRuntime: "cli-default",
		env: {
			SENPI_RPC_9274_GATE_DIR: gateDir,
			SENPI_RPC_9274_FAIL_PRESTART: "1",
		},
	});
	const client = new RpcClient({
		socketPath: host.socketPath,
		provider: "faux9274",
		model: "faux-1",
		keyRoot: host.agentDir,
	});
	try {
		await client.start();
		await client.openSession({ cwd: host.cwd });
		let promptExecutions = 0;
		const promptCompleted = new Promise<void>((resolve) => {
			client.onEvent((event) => {
				if (
					event.type === "message_start" &&
					event.message.role === "user" &&
					eventText(event.message) === "plain prompt"
				)
					promptExecutions++;
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					eventText(event.message) === "prompt complete"
				)
					resolve();
			});
		});
		const wake = client.sendCustomMessage(
			{ customType: "monitor.wake", content: "wake", display: false },
			{ triggerTurn: true },
		);
		await waitForFile(join(gateDir, "entered"));
		await expect(client.prompt("plain prompt")).resolves.toBe("queued");
		await writeFile(join(gateDir, "release"), "release");
		await wake;
		await timeout(promptCompleted, 5_000);
		expect(promptExecutions).toBe(1);
	} finally {
		await client.stop();
		await host.dispose();
		await rm(gateDir, { recursive: true, force: true });
	}
}, 120_000);
