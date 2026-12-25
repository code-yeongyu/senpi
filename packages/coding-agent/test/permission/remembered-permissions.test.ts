import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	appendApproved,
	approvedStorePath,
	listRememberedPermissions,
	removeRememberedPermissions,
} from "../../src/core/extensions/builtin/permission-system/storage.ts";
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
	it("lists each rule once in the order it was given, and removes one, an absent one and all", () => {
		const { agentDir, cwd, store } = project();
		expect(listRememberedPermissions(agentDir, cwd)).toEqual([]);
		expect(removeRememberedPermissions(agentDir, cwd, "all")).toBe(0);
		expect(existsSync(store)).toBe(false);

		appendApproved(agentDir, cwd, [rule("bash", "git *"), rule("edit", "src/*"), rule("bash", "git *")]);
		expect(listRememberedPermissions(agentDir, cwd)).toEqual([
			{ permission: "bash", pattern: "git *" },
			{ permission: "edit", pattern: "src/*" },
		]);
		expect(removeRememberedPermissions(agentDir, cwd, { permission: "bash", pattern: "ls *" })).toBe(0);
		expect(removeRememberedPermissions(agentDir, cwd, { permission: "bash", pattern: "git *" })).toBe(1);
		expect(readFileSync(store, "utf8")).not.toContain("git *");
		expect(listRememberedPermissions(agentDir, cwd)).toEqual([{ permission: "edit", pattern: "src/*" }]);
		expect(removeRememberedPermissions(agentDir, cwd, "all")).toBe(1);
		expect(listRememberedPermissions(agentDir, cwd)).toEqual([]);
	});

	it("reports a store it may not read instead of an empty list, and leaves a link's target alone", () => {
		const { agentDir, cwd, store } = project();
		mkdirSync(store, { recursive: true });
		expect(() => listRememberedPermissions(agentDir, cwd)).toThrow();
		expect(() => removeRememberedPermissions(agentDir, cwd, "all")).toThrow();
		rmSync(store, { recursive: true });

		const target = join(dirname(cwd), "elsewhere.jsonl");
		writeFileSync(target, "keep me\n");
		symlinkSync(target, store);
		expect(() => listRememberedPermissions(agentDir, cwd)).toThrow(/link/);
		expect(() => removeRememberedPermissions(agentDir, cwd, "all")).toThrow(/link/);
		expect(readFileSync(target, "utf8")).toBe("keep me\n");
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

		expect(removeRememberedPermissions(first.agentDir, first.cwd, "all")).toBeGreaterThan(0);
		for (const host of [first, second]) {
			const before = host.prompts();
			const again = run(host);
			(await host.waitForPrompt()).resolve("Deny");
			await again;
			expect(host.prompts()).toBe(before + 1);
		}
		expect(listRememberedPermissions(first.agentDir, first.cwd)).toEqual([]);
	}, 30_000);
});
