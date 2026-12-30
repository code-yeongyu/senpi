import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	appendApproved,
	approvedStoreLock,
	approvedStorePath,
	approvedStoreText,
	loadApproved,
	migratedMarkerPath,
} from "../../src/core/extensions/builtin/permission-system/storage.ts";
import { listRememberedPermissions, removeRememberedPermissions } from "../../src/modes/rpc/remembered-permissions.ts";
import { lockWithLossHandling } from "../../src/core/file-lock.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import { closeLiveHosts, createLiveHost, SHELL_FIXTURE_INPUT } from "./live-permission-host.ts";

const roots: string[] = [];
afterEach(async () => {
	await closeLiveHosts();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project() {
	const root = mkdtempSync(join(tmpdir(), "senpi-8870-"));
	roots.push(root);
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(cwd);
	return { agentDir, cwd, store: approvedStorePath(agentDir, cwd) };
}

const rule = (permission: string, pattern: string) => ({ permission, pattern, action: "allow" as const });

describe("remembered permission rules of a project (senpi#8870)", () => {
	it("lists each rule once in the order it was given, and removes one, an absent one and all", async () => {
		const { agentDir, cwd, store } = project();
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([]);
		expect(await removeRememberedPermissions(agentDir, cwd, "all")).toBe(0);
		expect(existsSync(store)).toBe(false);

		appendApproved(agentDir, cwd, [rule("bash", "git *"), rule("edit", "src/*"), rule("bash", "git *")]);
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([
			{ permission: "bash", pattern: "git *" },
			{ permission: "edit", pattern: "src/*" },
		]);
		expect(await removeRememberedPermissions(agentDir, cwd, { permission: "bash", pattern: "ls *" })).toBe(0);
		expect(await removeRememberedPermissions(agentDir, cwd, { permission: "bash", pattern: "git *" })).toBe(1);
		expect(readFileSync(store, "utf8")).not.toContain("git *");
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([{ permission: "edit", pattern: "src/*" }]);
		expect(await removeRememberedPermissions(agentDir, cwd, "all")).toBe(1);
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([]);
	});

	it("reports a store it may not read instead of an empty list, and leaves a link's target alone", async () => {
		const { agentDir, cwd, store } = project();
		mkdirSync(store, { recursive: true });
		await expect(listRememberedPermissions(agentDir, cwd)).rejects.toThrow();
		await expect(removeRememberedPermissions(agentDir, cwd, "all")).rejects.toThrow();
		rmSync(store, { recursive: true });

		const target = join(dirname(cwd), "elsewhere.jsonl");
		writeFileSync(target, "keep me\n");
		symlinkSync(target, store);
		await expect(listRememberedPermissions(agentDir, cwd)).rejects.toThrow(/link/);
		await expect(removeRememberedPermissions(agentDir, cwd, "all")).rejects.toThrow(/link/);
		expect(readFileSync(target, "utf8")).toBe("keep me\n");
	});

	it("keeps every removal when several arrive at once", async () => {
		const { agentDir, cwd } = project();
		const rules = Array.from({ length: 12 }, (_, index) => rule("bash", `tool-${index} *`));
		appendApproved(agentDir, cwd, rules);
		const removed = await Promise.all(rules.slice(1).map((one) => removeRememberedPermissions(agentDir, cwd, one)));
		expect(removed).toEqual(rules.slice(1).map(() => 1));
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([{ permission: "bash", pattern: "tool-0 *" }]);
	});

	it("shows rules a trusted project still keeps in its old file, and a removed one does not come back from there", async () => {
		const { agentDir, cwd } = project();
		await new ProjectTrustStore(agentDir).set(cwd, true);
		mkdirSync(join(cwd, ".senpi"));
		writeFileSync(
			join(cwd, ".senpi", "permissions-approved.jsonl"),
			[rule("bash", "git *"), rule("edit", "src/*")].map((one) => `${JSON.stringify(one)}\n`).join(""),
		);
		expect(await listRememberedPermissions(agentDir, cwd)).toHaveLength(2);
		expect(await removeRememberedPermissions(agentDir, cwd, { permission: "bash", pattern: "git *" })).toBe(1);
		expect(loadApproved(agentDir, cwd, true)).toEqual([rule("edit", "src/*")]);
		// The rest was taken over from the project by the removal, so it counts only with the person's trust.
		expect(loadApproved(agentDir, cwd)).toEqual([]);
	});

	it("keeps an answer for its session while the project's store does not count yet, and stores it once", async () => {
		const host = await createLiveHost({ preset: "ask" });
		const store = approvedStorePath(host.agentDir, host.cwd);
		appendApproved(host.agentDir, host.cwd, [rule("bash", "git *")]);
		writeFileSync(migratedMarkerPath(store), "");
		await host.bind();
		const run = () => host.runProbe("shell_fixture", SHELL_FIXTURE_INPUT, "run shell");
		const asked = run();
		(await host.waitForPrompt()).resolve("Allow always");
		await asked;
		await run();
		expect(host.prompts()).toBe(1);

		await host.runtimeHost.dispose();
		expect(loadApproved(host.agentDir, host.cwd)).toEqual([]);
		expect(loadApproved(host.agentDir, host.cwd, true)).toHaveLength(2);
	});

	it("does not ask again for an answer the store cannot hold", async () => {
		const host = await createLiveHost({ preset: "ask" });
		await host.bind();
		const input = { input: "first line\nsecond line" };
		const asked = host.runProbe("query_fixture", input, "run");
		(await host.waitForPrompt()).resolve("Allow always");
		await asked;
		await host.runProbe("query_fixture", input, "run again");
		expect(host.prompts()).toBe(1);
		expect(await listRememberedPermissions(host.agentDir, host.cwd)).toEqual([]);
	});

	it("asks for a rule that was removed while the session was starting", async () => {
		const first = await createLiveHost({ preset: "ask" });
		await first.bind();
		const run = (host: typeof first) => host.runProbe("shell_fixture", SHELL_FIXTURE_INPUT, "run shell");
		const asked = run(first);
		(await first.waitForPrompt()).resolve("Allow always");
		await asked;

		// The rules are read, and the removal lands before anything else of the start runs.
		const store = approvedStorePath(first.agentDir, first.cwd);
		const read = fs.readFileSync;
		let removed = false;
		fs.readFileSync = ((...args: Parameters<typeof read>) => {
			const content = read(...args);
			if (args[0] === store && !removed) {
				removed = true;
				writeFileSync(store, "");
			}
			return content;
		}) as typeof read;
		syncBuiltinESMExports();
		const second = await createLiveHost({ preset: "ask", shareHostWith: first });
		try {
			await second.bind();
		} finally {
			fs.readFileSync = read;
			syncBuiltinESMExports();
		}
		expect(removed).toBe(true);
		const again = run(second);
		(await second.waitForPrompt()).resolve("Deny");
		await again;
		expect(second.prompts()).toBe(1);
	});

	it("keeps an answer the store cannot hold across a preset change and another change of the store", async () => {
		const host = await createLiveHost({ preset: "ask" });
		await host.bind();
		const input = { input: "first line\nsecond line" };
		const asked = host.runProbe("query_fixture", input, "run");
		(await host.waitForPrompt()).resolve("Allow always");
		await asked;
		for (const preset of ["accept-edits", "ask"]) {
			host.setPreset(preset);
			await host.runProbe("query_fixture", input, `run under ${preset}`);
		}
		appendApproved(host.agentDir, host.cwd, [rule("bash", "git *")]);
		await host.runProbe("query_fixture", input, "run again");
		expect(host.prompts()).toBe(1);
	});

	it("waits for another host's change to the store and keeps it", async () => {
		const { agentDir, cwd, store } = project();
		const rules = ["git *", "ls *", "cat *"].map((pattern) => rule("bash", pattern));
		appendApproved(agentDir, cwd, rules);
		const other = await lockWithLossHandling(store, approvedStoreLock(store));
		const removal = removeRememberedPermissions(agentDir, cwd, { permission: "bash", pattern: "git *" });
		// While the other host holds the store, an answer given here is not written; its session keeps it.
		expect(() => appendApproved(agentDir, cwd, [rule("bash", "pwd *")])).toThrow();
		writeFileSync(store, approvedStoreText(rules.slice(0, 2)));
		await other.release();
		expect(await removal).toBe(1);
		expect(await listRememberedPermissions(agentDir, cwd)).toEqual([{ permission: "bash", pattern: "ls *" }]);
	});

	it("asks again in the session that gave the answer and in another open one", async () => {
		const first = await createLiveHost({ preset: "ask" });
		await first.bind();
		const second = await createLiveHost({ preset: "ask", shareHostWith: first });
		await second.bind();
		const run = (host: typeof first) => host.runProbe("shell_fixture", SHELL_FIXTURE_INPUT, "run shell");

		const asked = run(first);
		(await first.waitForPrompt()).resolve("Allow always");
		await asked;
		await run(second);
		expect([first.prompts(), second.prompts()]).toEqual([1, 0]);

		expect(await removeRememberedPermissions(first.agentDir, first.cwd, "all")).toBeGreaterThan(0);
		for (const host of [first, second]) {
			const before = host.prompts();
			const again = run(host);
			(await host.waitForPrompt()).resolve("Deny");
			await again;
			expect(host.prompts()).toBe(before + 1);
		}
		expect(await listRememberedPermissions(first.agentDir, first.cwd)).toEqual([]);
	});
});
