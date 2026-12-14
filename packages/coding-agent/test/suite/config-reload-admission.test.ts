import { mkdtempDisposable, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createConfigReloadHarness } from "./config-reload-harness.ts";
import { promptDuringReloadTeardown } from "./config-reload-teardown-support.ts";
import { createHarness, getAssistantTexts } from "./harness.ts";

afterEach(() => vi.useRealTimers());

describe("config reload during first-message admission", () => {
	it("does not dispatch a veto to extensions when a prompt is already being admitted", async () => {
		const veto = vi.fn(() => undefined);
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_reload", veto);
				},
			],
		});
		try {
			h.setResponses([fauxAssistantMessage("accepted")]);
			const prompt = h.session.prompt("first");
			const result = await h.session.reload();
			await prompt;
			expect(result.cancelled).toBe(true);
			expect(veto).not.toHaveBeenCalled();

			// The same handler must be reachable once admission ends.
			expect((await h.session.reload()).cancelled).toBe(false);
			expect(veto).toHaveBeenCalledTimes(1);
		} finally {
			h.cleanup();
		}
	});

	it("keeps the original observer when admission starts between the veto and the reload barrier", async () => {
		const settled: string[] = [];
		const h = await createHarness({
			extensionFactories: [
				(pi) => {
					pi.on("session_before_reload", () => undefined);
					pi.on("agent_settled", (_event, ctx) => {
						settled.push(ctx.sessionManager.getSessionId());
					});
				},
			],
		});
		const { session } = h;
		const original = h.getExtensionRunner();
		const sessionId = session.sessionId;
		const check = session.checkReloadVeto.bind(session);
		const checked = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		// Hold the real decision after its own post-handler check. Holding the handler itself would
		// exercise the inner veto, not the last check in reload() (#8693).
		const veto = vi.spyOn(session, "checkReloadVeto").mockImplementationOnce(async () => {
			const decision = await check();
			checked.resolve();
			await release.promise;
			return decision;
		});
		try {
			h.setResponses([fauxAssistantMessage("accepted")]);
			const reload = session.reload();
			await checked.promise;
			const prompt = session.prompt("first");
			release.resolve();
			const [result] = await Promise.all([reload, prompt]);
			expect(result.cancelled).toBe(true);
			expect(h.getExtensionRunner()).toBe(original);
			expect(settled).toEqual([sessionId]);
			expect(getAssistantTexts(h)).toEqual(["accepted"]);
		} finally {
			release.resolve();
			veto.mockRestore();
			h.cleanup();
		}
	});

	// omo#9365: a prompt can be admitted before the provider's agent run is marked active.
	it("defers a configuration reload until the admitted first request finishes", async () => {
		// Given: the real session is waiting on an asynchronous first-turn extension.
		await using root = await mkdtempDisposable(join(tmpdir(), "config-admission-"));
		await writeFile(join(root.path, "settings.json"), '{"theme":"dark"}');
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { harness, reloads, notify } = await createConfigReloadHarness(root.path, (pi) => {
			pi.on("before_agent_start", async () => {
				entered.resolve();
				await release.promise;
			});
		});
		harness.setResponses([fauxAssistantMessage("First request completed.")]);
		vi.useFakeTimers();
		const prompt = harness.session.prompt("Handle the first request");
		try {
			await entered.promise;
			// When: a watched configuration file changes during prompt admission.
			await writeFile(join(root.path, "settings.json"), '{"theme":"light"}');
			await notify(root.path, "settings.json");
			// Then: the host is not asked to retire the extension handling that request.
			expect([...reloads]).toEqual([]);
			expect(await harness.session.reload()).toMatchObject({ cancelled: true });
			release.resolve();
			await prompt;
			expect(reloads).toEqual([true]);
		} finally {
			release.resolve();
			await prompt;
			await harness.getExtensionRunner().emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		}
	});

	it("starts a prompt submitted during reload teardown only after the runtime is rebuilt", async () => {
		// Given/When: a prompt arrives while an explicit reload is inside the old runtime's shutdown handlers.
		const result = await promptDuringReloadTeardown();
		// Then: the request starts on the rebuilt runtime and its reply reaches the user on the first attempt.
		expect(result.order).toEqual(["runtime rebuilt", "request started"]);
		expect(result.replies).toEqual(["Request after reload completed."]);
		expect(result.providerRequests).toBe(1);
	});

	it.each(["admission", "provider"] as const)(
		"rechecks reload safety when %s starts during an asynchronous veto",
		async (phase) => {
			// Given: a pending configuration reload is still consulting an extension.
			await using root = await mkdtempDisposable(join(tmpdir(), "config-veto-admission-"));
			await writeFile(join(root.path, "settings.json"), '{"theme":"dark"}');
			const vetoEntered = Promise.withResolvers<void>();
			const releaseVeto = Promise.withResolvers<void>();
			const requestEntered = Promise.withResolvers<void>();
			const releaseRequest = Promise.withResolvers<void>();
			const { harness, reloads, notify } = await createConfigReloadHarness(root.path, (pi) => {
				pi.on("session_before_reload", async () => {
					vetoEntered.resolve();
					await releaseVeto.promise;
				});
				pi.on("before_agent_start", async () => {
					if (phase === "admission") {
						requestEntered.resolve();
						await releaseRequest.promise;
					}
				});
			});
			harness.setResponses([
				async () => {
					if (phase === "provider") {
						requestEntered.resolve();
						await releaseRequest.promise;
					}
					return fauxAssistantMessage("First request completed.");
				},
			]);
			vi.useFakeTimers();
			await writeFile(join(root.path, "settings.json"), '{"theme":"light"}');
			await notify(root.path, "settings.json");
			await vetoEntered.promise;
			const prompt = harness.session.prompt("Handle the first request");
			try {
				await requestEntered.promise;
				// When: the old idle check finishes after the first request has started.
				releaseVeto.resolve();
				await vi.advanceTimersByTimeAsync(0);
				// Then: reload stays pending until that request has settled.
				expect([...reloads]).toEqual([]);
				releaseRequest.resolve();
				await prompt;
				expect(reloads).toEqual([true]);
			} finally {
				releaseVeto.resolve();
				releaseRequest.resolve();
				await prompt;
				await harness.getExtensionRunner().emit({ type: "session_shutdown", reason: "quit" });
				harness.cleanup();
			}
		},
	);
});
