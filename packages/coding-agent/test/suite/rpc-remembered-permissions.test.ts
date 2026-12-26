import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appendApproved, approvedStorePath } from "../../src/core/extensions/builtin/permission-system/storage.ts";
import { classifyRpcMethod } from "../../src/modes/rpc/method-classes.ts";
import type { RpcCommand } from "../../src/modes/rpc/rpc-types.ts";
import { createInProcessRig } from "./rpc-inprocess-host-support.ts";
import { devices } from "./rpc-move-session-support.ts";

// senpi#8870: a client shows a project's "Always allow" rules and removes them, with no session open in that project.
describe("remembered permission rules over RPC (senpi#8870)", () => {
	it("lists and removes the rules of the project the caller names, and of no other", async () => {
		const fixture = await devices();
		await using host = createInProcessRig(fixture.agentA);
		const ask = async (command: Record<string, unknown>) => {
			const answer = await host.router.handle({ id: "rp", ...command } as RpcCommand);
			await host.settle();
			return answer;
		};
		const list = (cwd: string) => ask({ type: "list_remembered_permissions", cwd });
		const remove = (rest: Record<string, unknown>) =>
			ask({ type: "remove_remembered_permission", cwd: fixture.repoA, ...rest });
		const other = join(fixture.agentA, "other-project");
		mkdirSync(other, { recursive: true });
		const rules = [
			{ permission: "bash", pattern: "git *" },
			{ permission: "edit", pattern: "src/*" },
		];
		for (const cwd of [fixture.repoA, other])
			appendApproved(
				fixture.agentA,
				cwd,
				rules.map((rule) => ({ ...rule, action: "allow" })),
			);

		expect(await list(fixture.repoA)).toMatchObject({ success: true, data: { rules } });
		expect(await remove(rules[0] ?? {})).toMatchObject({ success: true, data: { removed: 1 } });
		expect(await remove(rules[0] ?? {})).toMatchObject({ success: true, data: { removed: 0 } });
		expect(await remove({ all: true })).toMatchObject({ success: true, data: { removed: 1 } });
		expect(await list(fixture.repoA)).toMatchObject({ success: true, data: { rules: [] } });
		expect(await list(other)).toMatchObject({ success: true, data: { rules } });
		expect(await host.list()).toEqual([]);
	});

	it("refuses an unclear request and a store it cannot read, and changes nothing", async () => {
		const fixture = await devices();
		await using host = createInProcessRig(fixture.agentA);
		const refused = async (command: Record<string, unknown>) => {
			const answer = await host.router.handle({ id: "rp", ...command } as RpcCommand);
			await host.settle();
			return answer;
		};
		appendApproved(fixture.agentA, fixture.repoA, [{ permission: "bash", pattern: "git *", action: "allow" }]);
		for (const command of [
			{ type: "list_remembered_permissions", cwd: "relative" },
			{ type: "remove_remembered_permission", cwd: fixture.repoA },
			{ type: "remove_remembered_permission", cwd: fixture.repoA, permission: "bash" },
			{ type: "remove_remembered_permission", cwd: fixture.repoA, permission: "bash", pattern: "git *", all: true },
		])
			expect(await refused(command)).toMatchObject({ success: false, errorCode: "invalid_argument" });
		expect(await refused({ type: "list_remembered_permissions", cwd: fixture.repoA })).toMatchObject({
			data: { rules: [{ permission: "bash", pattern: "git *" }] },
		});

		const unreadable = join(fixture.agentA, "unreadable-project");
		mkdirSync(unreadable, { recursive: true });
		mkdirSync(approvedStorePath(fixture.agentA, unreadable), { recursive: true });
		expect(await refused({ type: "list_remembered_permissions", cwd: unreadable })).toMatchObject({
			success: false,
			errorCode: "remembered_permissions_unavailable",
		});
	});

	it("needs the standing of a caller that may act on the device", () => {
		for (const type of ["list_remembered_permissions", "remove_remembered_permission"])
			expect(classifyRpcMethod({ type, cwd: "/project", all: true })).toBe("device_admin");
	});
});
