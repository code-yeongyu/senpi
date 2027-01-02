import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCacheKeepAliveExtension } from "../../../src/core/extensions/builtin/cache-keepalive/index.ts";
import { createHarness, createTestUiContext, type Harness } from "../harness.ts";

let harness: Harness | undefined;

describe("restored Anthropic keep-alive admission (#3140)", () => {
	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	it.each(["startup", "resume", "fork", "reload"] as const)(
		"does not spend on restored history or draft-only activity after %s",
		async (reason) => {
			vi.useFakeTimers();
			const warm = vi.fn(async () => ({ supported: false as const }));
			const h = await createHarness({
				api: "anthropic-messages",
				models: [{ id: "restored" }],
				settings: { promptCache: { keepAlive: { enabled: true, maxConsecutive: 1 } } },
				extensionFactories: [
					createCacheKeepAliveExtension({ warmPromptCache: warm, isPromptCachePrewarmModel: () => false }),
				],
			});
			harness = h;
			h.agent.sessionId = h.sessionManager.getSessionId();
			h.agent.state.model = { ...h.getModel(), baseUrl: "https://api.anthropic.com" };
			const assistant = fauxAssistantMessage("cached response");
			const cached = {
				...assistant,
				api: "anthropic-messages" as const,
				model: h.getModel().id,
				provider: h.getModel().provider,
				timestamp: Date.now(),
				usage: { ...assistant.usage, cacheRead: 45_000 },
			};
			h.sessionManager.appendMessage(cached);
			h.agent.state.messages = [cached];
			const runner = h.getExtensionRunner();
			const createContext = runner.createContext.bind(runner);
			vi.spyOn(runner, "createContext").mockImplementation((...args) => ({
				...createContext(...args),
				getPromptCacheSafeWaitSeconds: () => 300,
			}));
			await h.session.bindExtensions({});
			if (reason !== "startup") await runner.emit({ type: "session_start", reason });
			await vi.advanceTimersByTimeAsync(300_000);

			expect(warm).not.toHaveBeenCalled();

			h.session.recordUserActivity("draft");
			await vi.advanceTimersByTimeAsync(0);
			expect(warm).not.toHaveBeenCalled();
		},
	);

	it("admits a captured request once per real human turn, including across a reload", async () => {
		vi.useFakeTimers();
		const h = await createHarness({
			api: "anthropic-messages",
			models: [{ id: "restored" }],
			settings: { promptCache: { keepAlive: { maxConsecutive: 1 } } },
			extensionFactories: [createCacheKeepAliveExtension()],
		});
		harness = h;
		h.agent.sessionId = h.sessionManager.getSessionId();
		h.agent.state.model = { ...h.getModel(), baseUrl: "https://api.anthropic.com" };
		const runner = h.getExtensionRunner();
		const context = runner.createContext.bind(runner);
		vi.spyOn(runner, "createContext").mockImplementation((...args) => ({
			...context(...args),
			getPromptCacheSafeWaitSeconds: () => 300,
		}));
		await h.session.bindExtensions({ mode: "tui", uiContext: createTestUiContext() });
		const warm = vi.fn(async () => ({
			supported: true as const,
			usage: { input: 0, output: 0, cacheRead: 45_000, cacheWrite: 0 },
			usageRaw: {},
		}));
		const request = { warm, canExtend: () => true };
		const setCachedAnswer = () =>
			h.setResponses([
				() => {
					h.session.beginIdlePromptCacheCapture()?.(request);
					const response = fauxAssistantMessage("Cached reply");
					return { ...response, usage: { ...response.usage, cacheRead: 45_000 } };
				},
			]);

		h.session.recordUserActivity("prompt");
		setCachedAnswer();
		await h.session.prompt("Scheduled background input", { source: "extension" });
		await vi.advanceTimersByTimeAsync(240_000);
		expect(warm).not.toHaveBeenCalled();

		setCachedAnswer();
		await h.session.prompt("First human message");
		await vi.advanceTimersByTimeAsync(240_000);
		expect(warm).toHaveBeenCalledOnce();
		await runner.emit({ type: "session_start", reason: "reload" });
		expect(h.session.beginIdlePromptCacheCapture()).toBeUndefined();
		await vi.advanceTimersByTimeAsync(480_000);
		expect(warm).toHaveBeenCalledOnce();

		setCachedAnswer();
		await h.session.prompt("Second human message");
		await vi.advanceTimersByTimeAsync(240_000);
		expect(warm).toHaveBeenCalledTimes(2);
	});
});
