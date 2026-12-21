// senpi#9274
import { existsSync, watch } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(fauxModule())};
const gateDir = process.env.SENPI_RPC_9274_GATE_DIR;
if (!gateDir) throw new Error("SENPI_RPC_9274_GATE_DIR is required");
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
	faux.setResponses([fauxAssistantMessage("wake complete"), fauxAssistantMessage("prompt complete")]);
	pi.registerProvider(faux.provider);
	pi.on("before_agent_start", async () => {
		writeFileSync(entered, "entered");
		await waitForRelease();
	});
}`;

function messageHasText(message: unknown, expected: string): boolean {
	if (!message || typeof message !== "object" || !("content" in message)) return false;
	const content = (message as { content?: unknown }).content;
	if (typeof content === "string") return content === expected;
	if (!Array.isArray(content)) return false;
	return content.some(
		(part) =>
			part !== null &&
			typeof part === "object" &&
			"type" in part &&
			(part as { type?: unknown }).type === "text" &&
			"text" in part &&
			(part as { text?: unknown }).text === expected,
	);
}

async function waitForFile(path: string): Promise<void> {
	if (existsSync(path)) return;
	const target = basename(path);
	await new Promise<void>((resolve, reject) => {
		const watcher = watch(dirname(path), (_event, name) => {
			if (name !== target || !existsSync(path)) return;
			watcher.close();
			resolve();
		});
		watcher.on("error", (error) => {
			watcher.close();
			reject(error);
		});
	});
}

function bounded<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`${label}: deadline after ${ms}ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

// senpi#9274
test("acknowledges a plain prompt while a triggerTurn wake is starting and runs it to completion", async () => {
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

		let plainPromptStarts = 0;
		let promptCompleteSeen = false;
		const followUpCompleted = Promise.withResolvers<void>();
		client.onEvent((event) => {
			if (event.type === "message_start" && event.message.role === "user") {
				if (messageHasText(event.message, "plain prompt")) plainPromptStarts++;
			}
			if (event.type === "message_end" && event.message.role === "assistant") {
				if (messageHasText(event.message, "prompt complete")) promptCompleteSeen = true;
			}
			if (event.type === "agent_end" && promptCompleteSeen) {
				followUpCompleted.resolve();
			}
		});

		const wake = client.sendCustomMessage(
			{ customType: "monitor.wake", content: "wake", display: false },
			{ triggerTurn: true },
		);
		await waitForFile(join(gateDir, "entered"));

		const disposition = await bounded(client.prompt("plain prompt"), 2_000, "socket queued ack");
		expect(disposition).toBe("queued");

		await writeFile(join(gateDir, "release"), "release");
		await wake;
		await bounded(followUpCompleted.promise, 10_000, "socket follow-up completion");
		expect(plainPromptStarts).toBe(1);
		expect(promptCompleteSeen).toBe(true);
	} finally {
		await client.stop();
		await host.dispose();
		await rm(gateDir, { recursive: true, force: true });
	}
});

// senpi#9274
test("delivers queued ack and response over stdio before wake release and completes the follow-up turn", async () => {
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

		const queuedFrame = host.wait(
			(record) => record.type === "queued" && (record as { for_request?: string }).for_request === "plain",
			2_000,
		);
		const promptResponse = host.wait((record) => record.type === "response" && record.id === "plain", 2_000);
		const assistantReply = host.wait(
			(record) =>
				record.type === "message_end" &&
				typeof record.message === "object" &&
				record.message !== null &&
				(record.message as { role?: unknown }).role === "assistant" &&
				messageHasText(record.message, "prompt complete"),
			10_000,
		);

		host.send({ type: "prompt", id: "plain", sessionId, message: "plain prompt" });

		await expect(queuedFrame).resolves.toMatchObject({ type: "queued", for_request: "plain" });
		await expect(promptResponse).resolves.toMatchObject({
			type: "response",
			id: "plain",
			command: "prompt",
			success: true,
			data: { disposition: "queued" },
		});

		const followUpEnd = host.wait((record) => record.type === "agent_end", 10_000);
		await writeFile(join(gateDir, "release"), "release");
		await assistantReply;
		await followUpEnd;
	} finally {
		await host.dispose();
		await rm(gateDir, { recursive: true, force: true });
	}
});
