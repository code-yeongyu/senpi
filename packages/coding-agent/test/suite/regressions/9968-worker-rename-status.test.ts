/**
 * senpi#9968: a worker-hosted session publishes the new `name` on its own `session_status` (`cause: "rename"`)
 * broadcast for both `set_session_name` and auto-title.
 *
 * `session-worker.ts` attaches a replacement `workerSnapshot(entry)` on `output` frames only for listed record
 * types. Without `session_info_changed` on that list, the host reads the stale `snapshot.state.sessionName`
 * when publishing `cause: "rename"`.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { createCliRuntimeFactory } from "../../../src/main.ts";
import { createHostCore } from "../../../src/modes/rpc/multi-session-host.ts";
import { SessionEventWriter } from "../../../src/modes/rpc/session-event-writer.ts";

type WireRecord = Record<string, unknown> & { id?: string; type?: string; sessionId?: string };

const FAUX = pathToFileURL(fileURLToPath(new URL("../../../../ai/dist/providers/faux.js", import.meta.url))).href;
const AUTO_TITLE = "Auto Titled Worker";

const WORKER_EXTENSION = `import { fauxAssistantMessage, fauxProvider } from ${JSON.stringify(FAUX)};
export default function (pi) {
	const faux = fauxProvider({ api: "faux9968", provider: "faux9968" });
	faux.setResponses([
		fauxAssistantMessage("turn complete"),
		fauxAssistantMessage("<title>${AUTO_TITLE}</title>"),
	]);
	pi.registerProvider(faux.provider);
}
`;

const LEAN_ARGS = ["--mode", "rpc", "--multi-session", "--no-extensions", "--no-skills", "--no-context-files"];

let scratch: string;
let cwd: string;
let core: ReturnType<typeof createHostCore>;
let writer: SessionEventWriter;
let inbox: WireRecord[];
let listeners: Set<(record: WireRecord) => void>;
let serial = 0;

function waitFor(predicate: (record: WireRecord) => boolean, ms = 30_000): Promise<WireRecord> {
	const seen = inbox.find(predicate);
	if (seen) return Promise.resolve(seen);
	return new Promise((resolve, reject) => {
		const listener = (record: WireRecord): void => {
			if (!inbox.includes(record) || !predicate(record)) return;
			clearTimeout(timer);
			listeners.delete(listener);
			resolve(record);
		};
		const timer = setTimeout(() => {
			listeners.delete(listener);
			reject(new Error(`deadline waiting for ${String(predicate).replace(/\s+/g, " ").slice(0, 160)}`));
		}, ms);
		listeners.add(listener);
	});
}

async function send(command: Record<string, unknown>): Promise<WireRecord> {
	const id = `c-${++serial}`;
	const answered = waitFor((record) => record.type === "response" && record.id === id);
	const line = JSON.stringify({ ...command, id });
	const [, response] = await Promise.all([writer.withConnection("c", () => core.handle(line)), answered]);
	return response;
}

function renameStatuses(subscriptionId: unknown, sessionId: string): WireRecord[] {
	return inbox.filter(
		(record) =>
			record.type === "session_status" &&
			record.subscriptionId === subscriptionId &&
			record.sessionId === sessionId &&
			(record.lastChange as { cause?: unknown } | undefined)?.cause === "rename",
	);
}

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), "senpi-9968-"));
	cwd = join(scratch, "cwd");
	const agentDir = join(scratch, "agent");
	await mkdir(cwd);
	await mkdir(agentDir, { mode: 0o700 });
	const extension = join(scratch, "faux-ext.mjs");
	await writeFile(extension, WORKER_EXTENSION);
	const configuration = {
		parsed: parseArgs([...LEAN_ARGS, "--extension", extension]),
		cwd,
		agentDir,
		appMode: "rpc" as const,
	};
	writer = new SessionEventWriter(() => {});
	inbox = [];
	listeners = new Set();
	writer.registerConnection("c", {
		writeRaw: (line) => {
			for (const text of line.split("\n")) {
				if (text === "") continue;
				const record = JSON.parse(text) as WireRecord;
				inbox.push(record);
				for (const listener of [...listeners]) listener(record);
			}
		},
		waitForBackpressure: async () => {},
	});
	core = createHostCore(
		{
			agentDir,
			cwd,
			createRuntime: createCliRuntimeFactory(configuration),
			workerConfiguration: configuration,
			creationModel: { provider: "faux9968", modelId: "faux-1" },
		},
		writer,
		[],
		{ now: Date.now, idleEvictionMs: 1e12, emptyExitMs: 1e12, closeGraceMs: 1_000 },
	);
});

afterAll(async () => {
	await core.router.dispose();
	await core.machineOps.dispose();
	await rm(scratch, { recursive: true, force: true });
});

async function subscribe(): Promise<unknown> {
	const subscribed = await send({ type: "subscribe_sessions" });
	return (subscribed.data as { subscriptionId?: unknown } | undefined)?.subscriptionId;
}

it("publishes the updated name on session_status (cause: rename) for set_session_name", async () => {
	const subscriptionId = await subscribe();
	const manual = await send({ type: "open_session", cwd, provider: "faux9968", modelId: "faux-1", auto_title: false });
	expect(manual.success).toBe(true);
	const manualId = String((manual.data as { sessionId?: unknown }).sessionId);

	expect(await send({ type: "set_session_name", sessionId: manualId, name: "First Name" })).toMatchObject({
		success: true,
	});
	const firstRename = await waitFor(
		(record) =>
			record.type === "session_status" &&
			record.subscriptionId === subscriptionId &&
			record.sessionId === manualId &&
			(record.lastChange as { cause?: unknown } | undefined)?.cause === "rename",
	);
	expect(firstRename.name).toBe("First Name");

	expect(await send({ type: "set_session_name", sessionId: manualId, name: "Second Name" })).toMatchObject({
		success: true,
	});
	const secondRename = await waitFor(() => renameStatuses(subscriptionId, manualId).length >= 2);
	expect(secondRename).toBeDefined();
	expect(renameStatuses(subscriptionId, manualId)[1]?.name).toBe("Second Name");
});

it("publishes the updated name on session_status (cause: rename) for auto-title", async () => {
	const subscriptionId = await subscribe();
	const titled = await send({ type: "open_session", cwd, provider: "faux9968", modelId: "faux-1", auto_title: true });
	expect(titled.success).toBe(true);
	const titledId = String((titled.data as { sessionId?: unknown }).sessionId);

	expect(await send({ type: "prompt", sessionId: titledId, message: "hello worker" })).toMatchObject({
		success: true,
	});
	const autoRename = await waitFor(
		(record) =>
			record.type === "session_status" &&
			record.subscriptionId === subscriptionId &&
			record.sessionId === titledId &&
			(record.lastChange as { cause?: unknown } | undefined)?.cause === "rename",
	);
	expect(autoRename.name).toBe(AUTO_TITLE);
});
