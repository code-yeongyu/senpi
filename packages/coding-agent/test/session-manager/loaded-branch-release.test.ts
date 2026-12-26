import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { createHarness, type Harness } from "../suite/harness.ts";
import { assistantMsg, userMsg } from "../utilities.ts";

function retainedLoadedEntries(manager: SessionManager): number {
	return (
		(manager as unknown as { loadedBranch?: { readonly entries: readonly unknown[] } }).loadedBranch?.entries
			.length ?? 0
	);
}

describe("the loaded branch is dropped after its start-up readers", () => {
	const dirs: string[] = [];
	const harnesses: Harness[] = [];

	afterEach(() => {
		for (const harness of harnesses.splice(0)) harness.cleanup();
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("drops the captured branch when bindExtensions finishes, without an idle release", async () => {
		// given: an opened session whose first reads use the branch captured by the load
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "loaded-release-")));
		dirs.push(dir);
		const writer = SessionManager.create(dir, dir);
		writer.appendMessage(userMsg("first"));
		writer.appendMessage(assistantMsg("answer"));
		const file = writer.getSessionFile();
		if (file === undefined) throw new Error("expected a session file");
		writer.dispose();

		const manager = SessionManager.open(file, dir, dir);
		expect(retainedLoadedEntries(manager)).toBe(2);

		// when: createAgentSession reads the context and the host binds the session's extensions
		const harness = await createHarness({ sessionManager: manager });
		harnesses.push(harness);
		expect(retainedLoadedEntries(manager)).toBe(2);
		await harness.session.bindExtensions({});

		// then: the body rows are gone before any idle or memory release
		expect(retainedLoadedEntries(manager)).toBe(0);
		expect(await manager.getBranch()).toHaveLength(2);
	});

	it("releaseLoadedBranch drops the captured branch rows and a later getBranch still answers", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "loaded-release-direct-")));
		dirs.push(dir);
		const writer = SessionManager.create(dir, dir);
		writer.appendMessage(userMsg("question"));
		writer.appendMessage(assistantMsg("answer"));
		const file = writer.getSessionFile();
		if (file === undefined) throw new Error("expected a session file");
		writer.dispose();

		const manager = SessionManager.open(file, dir, dir);
		expect(retainedLoadedEntries(manager)).toBe(2);
		manager.releaseLoadedBranch();
		expect(retainedLoadedEntries(manager)).toBe(0);
		expect((await manager.getBranch()).map((entry) => entry.id)).toHaveLength(2);
		manager.dispose();
	});
});
