import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ExtensionToolContext } from "@code-yeongyu/senpi";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodemodeSessionManager } from "../src/extension/session-manager.ts";
import senpiCodemode, { type CodemodeExtensionAPI } from "../src/index.ts";
import { EVAL_EXECUTION_EVENT } from "../src/tool/eval-execution-event.ts";
import { WAKE_SOURCE_STATE_EVENT, type WakeSourceState } from "../src/extension/wake-source-state.ts";
import { Deferred, FakeKernel, fakeExtensionContext } from "./eval/fakes.ts";

interface RegisteredHandler {
	readonly event: string;
	readonly handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void;
}

class FakePi implements CodemodeExtensionAPI {
	readonly handlers: RegisteredHandler[] = [];
	readonly activeTools = new Set<string>(["eval"]);
	readonly emittedEvents: Array<{ readonly channel: string; readonly data: unknown }> = [];
	registeredTool: Parameters<CodemodeExtensionAPI["registerTool"]>[0] | undefined;

	readonly events = {
		emit: (channel: string, data: unknown): void => {
			this.emittedEvents.push({ channel, data });
		},
		on: (): (() => void) => () => {},
	};

	registerTool(tool: Parameters<CodemodeExtensionAPI["registerTool"]>[0]): void {
		this.activeTools.add(tool.name);
		if (tool.name === "eval") this.registeredTool = tool;
	}

	registerRemovedToolHint(): void {}

	on(event: string, handler: RegisteredHandler["handler"]): void {
		this.handlers.push({ event, handler });
	}

	getActiveTools(): string[] {
		return [...this.activeTools];
	}

	getAllTools(): readonly { readonly name: string }[] {
		return [...this.activeTools].map((name) => ({ name }));
	}

	setActiveTools(toolNames: string[]): void {
		this.activeTools.clear();
		for (const name of toolNames) this.activeTools.add(name);
	}

	async executeTool(): Promise<never> {
		throw new Error("nested tool execution was not expected");
	}

	sendMessage(): void {}
}

async function emit(pi: FakePi, eventName: string, event: unknown, ctx: ExtensionContext): Promise<void> {
	for (const entry of pi.handlers) {
		if (entry.event === eventName) await entry.handler(event, ctx);
	}
}

function makeManager(): CodemodeSessionManager & { readonly isDisposed: () => boolean } {
	let disposed = false;
	const kernel = new FakeKernel([
		{ type: "result", cellId: "c1", ok: true, valueRepr: "42", durationMs: 1 },
		{ type: "result", cellId: "c2", ok: true, valueRepr: "42", durationMs: 1 },
		{ type: "result", cellId: "c2b", ok: true, valueRepr: "42", durationMs: 1 },
		{ type: "result", cellId: "c3", ok: true, valueRepr: "42", durationMs: 1 },
	]);
	return {
		isDisposed: () => disposed,
		getKernel: async () => kernel,
		complete: async () => {
			throw new Error("unused");
		},
		dispose: async () => {
			disposed = true;
		},
	};
}

function sessionContext(): ExtensionToolContext {
	const base = fakeExtensionContext();
	return {
		...base,
		sessionManager: {
			...base.sessionManager,
			getSessionId: () => "test-session-7546",
			getSessionFile: () => undefined,
		},
	};
}

describe("codemode start without the shell the user asked for (senpi#9395)", () => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	const arch = Object.getOwnPropertyDescriptor(process, "arch");
	afterEach(() => {
		if (platform) Object.defineProperty(process, "platform", platform);
		if (arch) Object.defineProperty(process, "arch", arch);
		vi.unstubAllEnvs();
	});

	it.each([
		["bundled", "Bundled shell is not available for this build or host."],
		["Bundled", "SENPI_WINDOWS_SHELL must be auto, installed or bundled"],
	])(
		"SENPI_WINDOWS_SHELL=%s fails the eval call with the reason and creates no kernel manager",
		async (mode, reason) => {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			// No shell is built for ia32, so the case does not depend on what this machine has installed.
			Object.defineProperty(process, "arch", { configurable: true, value: "ia32" });
			vi.stubEnv("SENPI_GIT_BASH_PATH", undefined);
			vi.stubEnv("SENPI_WINDOWS_SHELL", mode);
			const pi = new FakePi();
			const createSessionManager = vi.fn(makeManager);
			senpiCodemode(pi, { createSessionManager });
			const ctx = sessionContext();

			await expect(emit(pi, "session_start", { type: "session_start", reason: "startup" }, ctx)).rejects.toThrow(
				reason,
			);
			await expect(
				pi.registeredTool?.execute(
					"c1",
					{ language: "js", code: "1", summary: "first" },
					undefined,
					undefined,
					ctx,
				),
			).rejects.toThrow(reason);
			expect(createSessionManager).not.toHaveBeenCalled();
		},
	);
});

describe("codemode reload veto while a cell runs", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	const askReload = async (pi: FakePi, ctx: ExtensionContext): Promise<unknown> =>
		await pi.handlers
			.find((entry) => entry.event === "session_before_reload")
			?.handler({ type: "session_before_reload" }, ctx);

	/** Settles once a detached cell was counted and no cell is counted any more: its completion notice was delivered. */
	function cellsAnnounced(pi: FakePi): Promise<void> {
		const announced = new Deferred<void>();
		let counted = false;
		pi.events.emit = (channel, data) => {
			if (channel !== WAKE_SOURCE_STATE_EVENT) return;
			const active = (data as WakeSourceState).activeCount > 0;
			if (counted && !active) announced.resolve(undefined);
			counted ||= active;
		};
		return announced.promise;
	}

	async function detachedCell(cellId: string) {
		vi.useFakeTimers();
		const pi = new FakePi();
		const announced = cellsAnnounced(pi);
		const kernel = new FakeKernel([]);
		senpiCodemode(pi, { createSessionManager: () => ({ ...makeManager(), getKernel: async () => kernel }) });
		const ctx = { ...sessionContext(), mode: "tui" as const };
		await emit(pi, "session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(await askReload(pi, ctx)).toBeUndefined();

		const started = kernel.deferNextRun();
		const call = pi.registeredTool?.execute(
			cellId,
			{ language: "js", code: "await longWork()", summary: "long work", on_timeout: "detach", timeout: 7_200 },
			undefined,
			undefined,
			ctx,
		);
		await started;
		await vi.advanceTimersByTimeAsync(30_000);
		await call;
		return { pi, kernel, ctx, announced };
	}

	it("holds a reload off for a detached cell and lets it through once the cell ends", async () => {
		const { pi, kernel, ctx, announced } = await detachedCell("long-work");
		expect(await askReload(pi, ctx)).toMatchObject({ cancel: true, reason: expect.stringContaining("long-work") });
		expect(kernel.interrupts).toEqual([]);

		kernel.completeDeferredRun({ type: "result", cellId: "long-work", ok: true, valueRepr: "1", durationMs: 1 });
		await announced;
		expect(await askReload(pi, ctx)).toBeUndefined();
	});

	it("lets a reload through at the cell's own deadline when the cell never ends", async () => {
		const { pi, kernel, ctx, announced } = await detachedCell("never-ends");
		await vi.advanceTimersByTimeAsync(7_100_000);
		expect(await askReload(pi, ctx)).toMatchObject({ cancel: true });

		await vi.advanceTimersByTimeAsync(100_000);
		expect(kernel.interrupts).toHaveLength(1);
		await announced;
		expect(await askReload(pi, ctx)).toBeUndefined();
	});

	it("runs both writes of a cell once when a reload is asked for between them", async () => {
		vi.stubEnv("SENPI_CODEMODE_FOREGROUND_SECONDS", "1");
		const directory = await mkdtemp(join(tmpdir(), "codemode-reload-writes-"));
		const sent = join(directory, "sent.txt");
		const betweenWrites = new Deferred<void>();
		const release = new Deferred<void>();
		const pi = new (class extends FakePi {
			override async executeTool(): Promise<never> {
				betweenWrites.resolve(undefined);
				await release.promise;
				throw new Error("released");
			}
		})();
		pi.setActiveTools(["eval", "pause"]);
		const announced = cellsAnnounced(pi);
		const ctx = { ...sessionContext(), mode: "tui" as const };
		senpiCodemode(pi);
		const reload = async (): Promise<"held" | "reloaded"> => {
			if ((await askReload(pi, ctx)) !== undefined) return "held";
			await emit(pi, "session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
			await emit(pi, "session_start", { type: "session_start", reason: "reload" }, ctx);
			return "reloaded";
		};
		try {
			await emit(pi, "session_start", { type: "session_start", reason: "startup" }, ctx);
			const code = [
				`const { appendFileSync } = await import("node:fs");`,
				`appendFileSync(${JSON.stringify(sent)}, "first\\n");`,
				`await tool.pause({}).catch(() => {});`,
				`appendFileSync(${JSON.stringify(sent)}, "second\\n");`,
			].join("\n");
			await pi.registeredTool?.execute(
				"two-writes",
				{ language: "js", code, summary: "send twice", on_timeout: "detach" },
				undefined,
				undefined,
				ctx,
			);
			await betweenWrites.promise;

			expect(await reload()).toBe("held");
			release.resolve(undefined);
			await announced;

			expect(await readFile(sent, "utf8")).toBe("first\nsecond\n");
			expect(await reload()).toBe("reloaded");
			expect(await readFile(sent, "utf8")).toBe("first\nsecond\n");
		} finally {
			release.resolve(undefined);
			await emit(pi, "session_shutdown", { type: "session_shutdown", reason: "quit" }, ctx);
			vi.unstubAllEnvs();
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("codemode reload shutdown recovery (K6, #7546)", () => {
	it("rebuilds runtime on first eval and reset:true after session_shutdown(reload) without session_start", async () => {
		const pi = new FakePi();
		const created: Array<ReturnType<typeof makeManager>> = [];
		senpiCodemode(pi, {
			createSessionManager: () => {
				const mgr = makeManager();
				created.push(mgr);
				return mgr;
			},
		});

		const ctx = sessionContext();
		await emit(pi, "session_start", { type: "session_start", reason: "startup" }, ctx);
		expect(created).toHaveLength(1);

		const before = await pi.registeredTool?.execute(
			"c1",
			{ language: "js", code: "40 + 2", summary: "before reload" },
			undefined,
			undefined,
			ctx,
		);
		expect(before?.content[0]?.type === "text" ? before.content[0].text : "").toContain("42");

		const staleTool = pi.registeredTool;
		await emit(pi, "session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
		expect(created[0]?.isDisposed()).toBe(true);

		const eventsBeforeRecovery = pi.emittedEvents.length;
		const after = await staleTool?.execute(
			"c2",
			{ language: "js", code: "40 + 2", summary: "after incomplete reload" },
			undefined,
			undefined,
			ctx,
		);
		expect(after?.content[0]?.type === "text" ? after.content[0].text : "").toContain("42");
		expect(created).toHaveLength(2);
		expect(pi.emittedEvents.slice(eventsBeforeRecovery).some((entry) => entry.channel === EVAL_EXECUTION_EVENT)).toBe(
			true,
		);

		const listAfterRecovery = await pi.registeredTool?.execute(
			"list-after-recovery",
			{ action: "list" },
			undefined,
			undefined,
			ctx,
		);
		expect(listAfterRecovery?.content[0]?.type === "text" ? listAfterRecovery.content[0].text : "").toContain("c2");

		const secondViaStaleTool = await staleTool?.execute(
			"c2b",
			{ language: "js", code: "40 + 2", summary: "second call through stale ref" },
			undefined,
			undefined,
			ctx,
		);
		expect(secondViaStaleTool?.content[0]?.type === "text" ? secondViaStaleTool.content[0].text : "").toContain("42");
		const listAfterSecond = await pi.registeredTool?.execute(
			"list-after-second",
			{ action: "list" },
			undefined,
			undefined,
			ctx,
		);
		expect(listAfterSecond?.content[0]?.type === "text" ? listAfterSecond.content[0].text : "").toContain("c2b");

		await emit(pi, "session_shutdown", { type: "session_shutdown", reason: "reload" }, ctx);
		const afterReset = await staleTool?.execute(
			"c3",
			{ language: "js", code: "40 + 2", reset: true, summary: "reset after incomplete reload" },
			undefined,
			undefined,
			ctx,
		);
		expect(afterReset?.content[0]?.type === "text" ? afterReset.content[0].text : "").toContain("42");
		expect(created).toHaveLength(3);
	});

	for (const reason of ["quit", "new", "resume", "fork", undefined] as const) {
		it(`keeps runtime disposed on terminal session_shutdown (reason=${String(reason)})`, async () => {
			const pi = new FakePi();
			let createCount = 0;
			senpiCodemode(pi, {
				createSessionManager: () => {
					createCount += 1;
					return makeManager();
				},
			});

			const ctx = sessionContext();
			await emit(pi, "session_start", { type: "session_start", reason: "startup" }, ctx);
			await emit(
				pi,
				"session_shutdown",
				reason === undefined ? { type: "session_shutdown" } : { type: "session_shutdown", reason },
				ctx,
			);

			await expect(
				pi.registeredTool?.execute(
					"c-dead",
					{ language: "js", code: "1", summary: "after terminal shutdown" },
					undefined,
					undefined,
					ctx,
				),
			).rejects.toMatchObject({ name: "CodemodeSessionDisposedError" });
			expect(createCount).toBe(1);
		});
	}
});
