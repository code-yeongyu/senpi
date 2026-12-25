import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { HookDispatchResult } from "../../src/core/extensions/builtin/hooks/dispatcher.ts";
import { applyStopHookResult, STOP_STATE_CUSTOM_TYPE } from "../../src/core/extensions/builtin/hooks/stop-adapter.ts";
import {
	getLatestCheckpoint,
	persistCheckpoint,
} from "../../src/core/extensions/builtin/compaction/checkpoint-state.ts";
import type { ExtensionContext } from "../../src/core/extensions/index.ts";
import { SessionPageReader } from "../../src/core/session-page-reader.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import { userMsg } from "../utilities.ts";

const NO_DECISION: HookDispatchResult = {
	decision: { kind: "none" },
	diagnostics: [],
	executableHandlers: [],
	matchedHandlers: [],
	skipped: [],
	summaries: [],
};

function contextOf(sessionManager: SessionManager): ExtensionContext {
	return { sessionManager } as unknown as ExtensionContext;
}

describe("latestCheckpoint and latestStopStates fold while the session file loads", () => {
	let dir: string;
	let session: SessionManager | undefined;

	beforeEach(() => {
		dir = realpathSync(mkdtempSync(join(tmpdir(), "fold-at-load-turn-")));
	});

	afterEach(() => {
		session?.dispose();
		session = undefined;
		vi.restoreAllMocks();
		rmSync(dir, { recursive: true, force: true });
	});

	it("answers the latest checkpoint and stop state after an open without reading any entry line", async () => {
		const writer = SessionManager.create(dir, dir);
		const sessionId = writer.getSessionId();
		writer.appendMessage(userMsg("first"));
		const checkpoint = {
			activeTools: ["read"],
			thinkingLevel: "high" as const,
			modelId: "m1",
			agentName: "builder",
			timestamp: 1700000000000,
			model: { provider: "p", modelId: "m1" },
		};
		persistCheckpoint(checkpoint, {
			appendEntry: (customType, data) => {
				writer.appendCustomEntry(customType, data);
			},
		});
		writer.appendCustomEntry(STOP_STATE_CUSTOM_TYPE, { sessionId, turnKey: "0:leaf", count: 3 });
		const file = writer.getSessionFile();
		if (file === undefined) throw new Error("expected a session file");
		writer.dispose();

		session = await SessionManager.openAsync(file, dir, dir);
		const reads = vi.spyOn(SessionPageReader.prototype, "readLines");

		await expect(getLatestCheckpoint(contextOf(session))).resolves.toEqual(checkpoint);
		const appended: unknown[] = [];
		await applyStopHookResult(
			{
				appendEntry: (customType: string, data?: unknown) => {
					appended.push({ customType, data });
				},
				sendUserMessage: () => undefined,
			},
			contextOf(session),
			NO_DECISION,
			{ sessionId, turnKey: "0:leaf" },
		);

		expect(reads).not.toHaveBeenCalled();
		expect(appended).toEqual([
			{ customType: STOP_STATE_CUSTOM_TYPE, data: { count: 3, sessionId, turnKey: "0:leaf" } },
		]);
	});

	it("folds only the entries appended since the open", async () => {
		const writer = SessionManager.create(dir, dir);
		writer.appendMessage(userMsg("first"));
		const file = writer.getSessionFile();
		if (file === undefined) throw new Error("expected a session file");
		writer.dispose();

		session = await SessionManager.openAsync(file, dir, dir);
		const first = await getLatestCheckpoint(contextOf(session));
		expect(first).toBeNull();

		const checkpoint = { activeTools: [], thinkingLevel: null, agentName: "later", timestamp: 1700000001000 };
		persistCheckpoint(checkpoint, {
			appendEntry: (customType, data) => {
				session?.appendCustomEntry(customType, data);
			},
		});
		const reads = vi.spyOn(SessionPageReader.prototype, "readLines");

		await expect(getLatestCheckpoint(contextOf(session))).resolves.toEqual(checkpoint);
		expect(reads).not.toHaveBeenCalled();
	});
});
