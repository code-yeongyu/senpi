import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MissingSessionCwdError } from "../../../src/core/session-cwd.ts";
import { liveSessionWritePaths } from "../../../src/core/session-write-reservation.ts";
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
		const sessionDir = runtime.session.sessionManager.getSessionDir();
		const stored = () => readdirSync(sessionDir).filter((name) => name.startsWith("exported"));

		await expect(runtime.importFromJsonl(exported)).rejects.toThrow(MissingSessionCwdError);
		expect(stored()).toEqual([]);
		expect(liveSessionWritePaths()).not.toContain(join(sessionDir, "exported.jsonl"));

		const here = runtime.session.sessionManager.getCwd();
		expect(await runtime.importFromJsonl(exported, here)).toEqual({ cancelled: false });
		expect(stored()).toEqual(["exported.jsonl"]);
	});

	it("leaves a file already in the session folder intact when its folder is missing", async () => {
		const { runtime } = await createRuntimeForTest(() => {});
		const sessionDir = runtime.session.sessionManager.getSessionDir();
		const gone = join(tmpdir(), `pi-import-gone-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(gone, { recursive: true });
		cleanups.push(() => rmSync(gone, { recursive: true, force: true }));
		const timestamp = "2026-12-25T00:00:00.000Z";
		const content = `${[
			{ type: "session", version: 3, id: "0199bbbb-0000-7000-8000-00000000abce", timestamp, cwd: gone },
			{
				type: "message",
				id: "a1b2c3d4",
				parentId: null,
				timestamp,
				message: { role: "user", content: "hi", timestamp: 1 },
			},
		]
			.map((line) => JSON.stringify(line))
			.join("\n")}\n`;
		const storedPath = join(sessionDir, "already-here.jsonl");
		writeFileSync(storedPath, content);
		rmSync(gone, { recursive: true });

		await expect(runtime.importFromJsonl(storedPath)).rejects.toThrow(MissingSessionCwdError);
		expect(existsSync(storedPath)).toBe(true);
		expect(readFileSync(storedPath, "utf8")).toBe(content);
		expect(readdirSync(sessionDir).filter((name) => name.startsWith("already-here"))).toEqual(["already-here.jsonl"]);
		expect(liveSessionWritePaths()).not.toContain(storedPath);
	});
});
