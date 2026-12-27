import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Ticker, tickerClock } from "@earendil-works/pi-tui";
import { describe, expect, test, vi } from "vitest";
import {
	loadEntriesFromFileAsync,
	SessionManager,
	setSessionEntryLoaderForTesting,
} from "../src/core/session-manager.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { assistantMsg, userMsg } from "./utilities.ts";

type HookStatusTickerPrototype = {
	startToolHookStatusTimer(this: HookStatusTickerThis): void;
};

type HookStatusTickerThis = {
	hookStatusTicker: Ticker | undefined;
	sessionManager: Pick<SessionManager, "getEntryCount">;
	refreshToolHookStatuses(): void;
};

describe("InteractiveMode hook status ticker", () => {
	test("steps the hook status row on the shared ticker clock, once per start", () => {
		// Given
		const prototype = InteractiveMode.prototype as unknown as HookStatusTickerPrototype;
		const ticker: Ticker = { stop: vi.fn() };
		const every = vi.spyOn(tickerClock, "every").mockReturnValue(ticker);
		const fakeThis: HookStatusTickerThis = {
			hookStatusTicker: undefined,
			sessionManager: { getEntryCount: () => 0 },
			refreshToolHookStatuses: vi.fn(),
		};

		try {
			// When
			prototype.startToolHookStatusTimer.call(fakeThis);
			prototype.startToolHookStatusTimer.call(fakeThis);
			every.mock.calls[0]?.[1]();

			// Then
			expect(every).toHaveBeenCalledExactlyOnceWith(32, expect.any(Function));
			expect(fakeThis.hookStatusTicker).toBe(ticker);
			expect(fakeThis.refreshToolHookStatuses).toHaveBeenCalledTimes(1);
		} finally {
			vi.restoreAllMocks();
		}
	});

	test.each([
		[0, 32],
		[999, 32],
		[1000, 1000],
	])("uses %i entries to select a %i ms cadence", (entryCount, intervalMs) => {
		const prototype = InteractiveMode.prototype as unknown as HookStatusTickerPrototype;
		const every = vi.spyOn(tickerClock, "every").mockReturnValue({ stop: vi.fn() });
		const session = SessionManager.inMemory();
		for (let i = 0; i < entryCount; i++) session.appendCustomEntry("synthetic", { index: i });
		const fakeThis: HookStatusTickerThis = {
			hookStatusTicker: undefined,
			sessionManager: session,
			refreshToolHookStatuses: vi.fn(),
		};

		try {
			prototype.startToolHookStatusTimer.call(fakeThis);

			expect(every).toHaveBeenCalledExactlyOnceWith(intervalMs, expect.any(Function));
		} finally {
			vi.restoreAllMocks();
		}
	});

	test("starts the ticker on a trimmed persisted session without loading history", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "hook-status-count-"));
		const every = vi.spyOn(tickerClock, "every").mockReturnValue({ stop: vi.fn() });
		let loadCount = 0;
		const restoreLoader = setSessionEntryLoaderForTesting((...args) => {
			loadCount++;
			return loadEntriesFromFileAsync(...args);
		});
		try {
			const session = SessionManager.create(tempDir, tempDir);
			session.appendMessage(assistantMsg("ready"));
			const firstKeptEntryId = session.appendMessage(userMsg("kept"));
			for (let i = 0; i < 998; i++) session.appendMessage(userMsg(`turn ${i}`));
			session.appendCompaction("summary", firstKeptEntryId, 100);
			expect(session.getEntryCount()).toBe(1001);
			const owner: HookStatusTickerThis = {
				sessionManager: session,
				hookStatusTicker: undefined,
				refreshToolHookStatuses: vi.fn(),
			};
			const prototype = InteractiveMode.prototype as unknown as HookStatusTickerPrototype;
			prototype.startToolHookStatusTimer.call(owner);
			expect(every).toHaveBeenCalledExactlyOnceWith(1_000, expect.any(Function));
			expect(loadCount).toBe(0);
		} finally {
			restoreLoader();
			vi.restoreAllMocks();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
