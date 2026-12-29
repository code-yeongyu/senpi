import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ExtensionToolContext } from "@code-yeongyu/senpi";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CodemodeSessionManager } from "../src/extension/session-manager.ts";
import senpiCodemode, { type CodemodeExtensionAPI } from "../src/index.ts";
import { FakeKernel, fakeExtensionContext, result } from "./eval/fakes.ts";

/** senpi#10052: a process that ends without closing its session leaves its detached cells' ends to the next opening. */

type Message = Parameters<CodemodeExtensionAPI["sendMessage"]>[0];
type SendOptions = Parameters<CodemodeExtensionAPI["sendMessage"]>[1];

let cwd: string;

beforeEach(async () => {
	cwd = await mkdtemp(join(tmpdir(), "senpi-codemode-ledger-"));
	await mkdir(join(cwd, ".senpi"), { recursive: true });
	await writeFile(
		join(cwd, ".senpi", "codemode.json"),
		JSON.stringify({ languages: { py: false, js: true, rb: false, jl: false }, cellTimeoutSeconds: 1 }),
	);
});

afterEach(async () => {
	vi.useRealTimers();
	await rm(cwd, { recursive: true, force: true });
});

/** One process that holds the session: its own extension instance on the session's file. */
class Process {
	readonly kernel = new FakeKernel([]);
	readonly sent: Array<{ readonly message: Message; readonly options: SendOptions }> = [];
	readonly ctx: ExtensionToolContext;
	readonly #handlers: Array<{ event: string; handler: (event: unknown, ctx: ExtensionContext) => unknown }> = [];
	#tool: Parameters<CodemodeExtensionAPI["registerTool"]>[0] | undefined;

	constructor(options: { readonly mode?: "tui" | "print"; readonly model?: boolean; readonly file?: string } = {}) {
		const manager: CodemodeSessionManager = {
			getKernel: async () => this.kernel,
			dispose: async () => {},
			complete: async () => {
				throw new Error("unused");
			},
		};
		const pi: CodemodeExtensionAPI = {
			registerTool: (tool) => {
				if (tool.name === "eval") this.#tool = tool;
			},
			registerRemovedToolHint: () => {},
			on: (event, handler) => void this.#handlers.push({ event, handler }),
			getActiveTools: () => ["eval"],
			getAllTools: () => [{ name: "eval" }],
			executeTool: async () => {
				throw new Error("unused");
			},
			sendMessage: (message, sendOptions) => void this.sent.push({ message, options: sendOptions }),
		};
		senpiCodemode(pi, { createSessionManager: () => manager });
		const base = fakeExtensionContext();
		this.ctx = {
			...base,
			cwd,
			mode: options.mode ?? "tui",
			model: options.model === false ? undefined : Object.assign(Object.create(null), { id: "fake-model" }),
			sessionManager: Object.assign(Object.create(null), {
				getSessionId: () => "ledger-session",
				getSessionFile: () => join(cwd, options.file ?? "session.jsonl"),
			}),
		};
	}

	async emit(event: string, payload: unknown): Promise<void> {
		for (const entry of this.#handlers) if (entry.event === event) await entry.handler(payload, this.ctx);
	}

	async open(reason = "startup"): Promise<this> {
		await this.emit("session_start", { type: "session_start", reason });
		return this;
	}

	/** Runs a cell until it is in the background. */
	async detach(cellId: string): Promise<void> {
		if (this.#tool === undefined) throw new Error("eval was not registered");
		vi.useFakeTimers();
		const started = this.kernel.deferNextRun();
		const execution = this.#tool.execute(
			cellId,
			{ language: "js", code: "await forever", summary: "send the letter", on_timeout: "detach" },
			undefined,
			undefined,
			this.ctx,
		);
		await started;
		await vi.advanceTimersByTimeAsync(1_000);
		await execution;
		vi.useRealTimers();
	}

	notices(): string[] {
		return this.sent.map(({ message }) => String(message.content));
	}
}

async function ledgerIds(): Promise<string[]> {
	const file = JSON.parse(await readFile(join(cwd, "session-artifacts", "kernels", "detached-cells.json"), "utf8"));
	return file.cells.map((cell: { cellId: string }) => cell.cellId);
}

/** Waits until the session's ledger file holds exactly these cells. */
async function ledgerHolds(...ids: string[]): Promise<void> {
	await vi.waitFor(async () => expect(await ledgerIds()).toEqual(ids));
}

it("the next opening says once what became of a cell its process left running, and wakes the session", async () => {
	const died = await new Process().open();
	await died.detach("cell-1");
	await ledgerHolds("cell-1");

	const next = await new Process().open();
	expect(next.sent).toHaveLength(1);
	expect(next.notices()[0]).toContain('Detached eval cell cell-1 (js) ("send the letter") was still running');
	expect(next.notices()[0]).toContain("Its result is unknown.");
	expect(next.sent[0]?.options).toEqual({ triggerTurn: true, deliverAs: "steer" });
	await ledgerHolds();

	expect((await new Process().open()).sent).toEqual([]);
});

it.each([
	["finished", async (p: Process) => p.kernel.completeDeferredRun(result("cell-1", "42"))],
	["was ended by a full stop", async (p: Process) => await p.emit("session_stop", {})],
	["was cancelled when its session closed", async (p: Process) => await p.emit("session_shutdown", {})],
	["was cancelled by a reload", async (p: Process) => await p.emit("session_shutdown", { reason: "reload" })],
])("says nothing about a cell that %s", async (_how, end) => {
	const before = await new Process().open();
	await before.detach("cell-1");
	await ledgerHolds("cell-1");
	await end(before);
	await ledgerHolds();

	expect((await new Process().open()).sent).toEqual([]);
});

it("is on disk before the model hears that the cell is in the background", async () => {
	const process = await new Process().open();
	await process.detach("cell-1");
	expect(await ledgerIds()).toEqual(["cell-1"]);
});

it("names every cell left running in one message, beside a cell that detaches meanwhile", async () => {
	const died = await new Process().open();
	await died.detach("cell-1");
	await died.detach("cell-2");
	await ledgerHolds("cell-1", "cell-2");

	const next = new Process({ model: false });
	await next.open();
	expect(next.sent).toEqual([]);
	await next.detach("cell-3");
	await ledgerHolds("cell-1", "cell-2", "cell-3");

	const last = await new Process().open();
	expect(last.sent).toHaveLength(1);
	expect(last.notices()[0]).toMatch(/cell-1[^]*cell-2[^]*cell-3/);
	await ledgerHolds();
});

it("a print run reads it with its own prompt", async () => {
	const died = await new Process().open();
	await died.detach("cell-1");
	await ledgerHolds("cell-1");

	const next = await new Process({ mode: "print" }).open();
	expect(next.sent.map(({ options }) => options)).toEqual([{ triggerTurn: false, deliverAs: "nextTurn" }]);
	await ledgerHolds();
});

it("a session of another file, a fork among them, isn't told", async () => {
	const died = await new Process().open();
	await died.detach("cell-1");
	await ledgerHolds("cell-1");

	expect((await new Process({ file: "fork.jsonl" }).open("fork")).sent).toEqual([]);
	await ledgerHolds("cell-1");
});
