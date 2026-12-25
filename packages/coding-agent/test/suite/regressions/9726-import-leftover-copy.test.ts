import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MissingSessionCwdError } from "../../../src/core/session-cwd.ts";
import { createRuntimeFixture } from "../agent-session-runtime-support.ts";

describe("importing a session that cannot be opened", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	const createRuntimeForTest = createRuntimeFixture(cleanups);

	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	it("leaves no copy behind, and stores the session once when it is then continued in this folder", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		await runtime.session.prompt("hello");
		const outside = join(tmpdir(), `pi-import-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const gone = join(outside, "gone");
		mkdirSync(gone, { recursive: true });
		cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
		const exported = join(outside, "exported.jsonl");
		const timestamp = "2026-12-25T00:00:00.000Z";
		const lines = [
			{ type: "session", version: 3, id: "0199bbbb-0000-7000-8000-00000000abcd", timestamp, cwd: gone },
			{
				type: "message",
				id: "a1b2c3d4",
				parentId: null,
				timestamp,
				message: { role: "user", content: "hi", timestamp: 1 },
			},
		];
		writeFileSync(exported, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		rmSync(gone, { recursive: true });
		const stored = () =>
			readdirSync(runtime.session.sessionManager.getSessionDir()).filter((name) => name.startsWith("exported"));

		await expect(runtime.importFromJsonl(exported)).rejects.toThrow(MissingSessionCwdError);
		expect(stored()).toEqual([]);

		const here = runtime.session.sessionManager.getCwd();
		expect(await runtime.importFromJsonl(exported, here)).toEqual({ cancelled: false });
		expect(stored()).toEqual(["exported.jsonl"]);
	});
});
