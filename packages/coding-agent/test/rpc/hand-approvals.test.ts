// R3 hand_link approvals (HAP2): the owner's modes are read from the forwarder's stamp fail-closed, and a call's family
// is this machine's reading of what it calls, so no field the brain chooses can move a call into a looser family.
import { describe, expect, it } from "vitest";
import {
	DENY_EVERY_FAMILY,
	effectiveModes,
	familyOf,
	HAND_LINK_FAMILIES,
	type HandLinkModes,
	readHostApprovals,
} from "../../src/modes/rpc/hand-approvals.ts";

const every = (mode: "deny" | "prompt" | "allow"): HandLinkModes =>
	Object.fromEntries(HAND_LINK_FAMILIES.map((family) => [family, mode])) as HandLinkModes;

describe("HAP2 hand_link approval modes and families", () => {
	it("a stamp that does not read denies every family", () => {
		for (const stamp of [
			undefined,
			null,
			"allow",
			{ modes: every("allow") },
			{ v: 2, modes: every("allow") },
			{ v: 1 },
			{ v: 1, modes: "allow" },
		])
			expect(readHostApprovals(stamp)).toEqual(DENY_EVERY_FAMILY);
	});

	it("a family the stamp leaves out, or names with an unknown mode, is denied; an unknown family is ignored", () => {
		expect(readHostApprovals({ v: 1, modes: { shell: "allow", eval: "always", read: "allow" } })).toEqual({
			...DENY_EVERY_FAMILY,
			shell: "allow",
		});
	});

	it("eval, agents and threads are never looser than the stricter of shell and write", () => {
		expect(effectiveModes({ ...every("allow"), write: "prompt" })).toEqual({
			...every("allow"),
			write: "prompt",
			eval: "prompt",
			agents: "prompt",
			threads: "prompt",
		});
		expect(effectiveModes({ ...every("allow"), shell: "deny" })).toMatchObject({
			eval: "deny",
			agents: "deny",
			threads: "deny",
			mcp: "allow",
		});
	});

	it.each([
		["bash", "shell"],
		["bash_input", "shell"],
		["kill_bash", "shell"],
		["monitor", "shell"],
		["eval", "eval"],
		["write", "write"],
		["edit", "write"],
		["apply_patch", "write"],
		["lsp_rename", "write"],
		["memory", "write"],
		["browser_click", "ui_control"],
		["computer", "ui_control"],
		["thread_send", "threads"],
		["thread_read", "threads"],
		["thread_list", "threads"],
		["task", "agents"],
		["task_create", "agents"],
		["look_at", "agents"],
		["mcp__docs__search", "mcp"],
		["webfetch", "network"],
		["web_search", "network"],
		["count", "other"],
		["read", "read"],
		["grep", "read"],
		["bash_output", "read"],
		["lsp_diagnostics", "read"],
	] as const)("the tool %s is %s", (name, family) => {
		expect(familyOf({ name })).toBe(family);
	});

	it("a device file operation is classified by its op, never by the name it carries", () => {
		expect(["read", "list", "stat"].map((op) => familyOf({ name: `file.${op}`, op }))).toEqual([
			"read",
			"read",
			"read",
		]);
		expect(["write", "rename", "remove", "mkdir"].map((op) => familyOf({ name: "file.read", op }))).toEqual([
			"write",
			"write",
			"write",
			"write",
		]);
		expect(familyOf({ name: "file.run", op: "run" })).toBe("shell");
		expect(familyOf({ name: "read", op: "chmod" })).toBe("other");
	});
});
