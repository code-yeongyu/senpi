import { afterEach, describe, expect, it } from "vitest";
import { bashRuleNotice } from "../../src/core/extensions/builtin/permission-system/bash-rule-notice.ts";
import { fromConfig } from "../../src/core/extensions/builtin/permission-system/config.ts";
import permissionSystemExtension from "../../src/core/extensions/builtin/permission-system/index.ts";
import { createHarness, createTestUiContext, type Harness } from "../suite/harness.ts";

const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

const notice = (pattern: string, action: "allow" | "ask" | "deny" = "deny", permission = "bash") =>
	bashRuleNotice({ permission, pattern, action });

async function noticesAtStart(permission: Record<string, unknown>, cli?: string): Promise<string[]> {
	const notices: string[] = [];
	const harness = await createHarness({
		extensionFactories: [permissionSystemExtension],
		fileSettings: true,
		settingsContent: JSON.stringify({ permission }),
		...(cli === undefined ? {} : { extensionFlagValues: new Map([["permission", cli]]) }),
	});
	harnesses.push(harness);
	const ui = createTestUiContext();
	await harness.session.bindExtensions({ uiContext: { ...ui, notify: (message: string) => notices.push(message) } });
	return notices.flatMap((message) => message.split("\n"));
}

describe("a bash rule that names more than the command", () => {
	it.each([
		["rm -rf *", "rm *"],
		["git push --force*", "git push *"],
		["git push origin main", "git push *"],
		["./deploy.sh", "deploy.sh *"],
		["/usr/bin/rm*", "rm *"],
		["curl * | sh", "curl *"],
	])("%s gets a notice with the spelling that works: %s", (pattern, use) => {
		const command = use.slice(0, -2);
		const expected = `A bash rule for "${command}" may not be in effect: it names more than the command, and senpi compares the command itself. Write "${use}" instead; it also covers every other ${command}.`;
		expect(notice(pattern)).toBe(expected);
		expect(notice(pattern, "ask")).toBe(expected);
		expect(notice(use)).toBeUndefined();
	});

	it("shows nothing of the rule itself, neither a home path nor an argument", () => {
		const rules = fromConfig({ bash: { "~/bin/deploy.sh --token abc*": "deny" } });
		const shown = rules.map(bashRuleNotice).join();
		expect(shown).toContain('A bash rule for "deploy.sh" may not be in effect');
		expect(shown).not.toMatch(/abc|bin\/|~|home/i);
	});

	it.each(["*rm -rf*", "*/deploy.sh", "* --force*", "*hunter2 login*", "?m -rf *"])(
		"%s begins with a wildcard: a notice without any name, because part of the rule would be guessed as one",
		(pattern) => {
			expect(notice(pattern)).toBe(
				"A bash rule may not be in effect: it names more than the command, and senpi compares the command itself.",
			);
		},
	);

	it("guesses no command where the pattern can't be read as one, and shows nothing hidden", () => {
		for (const pattern of ["rm\u001b[2J -rf *", 'rm "-rf *', "r\u202em -rf *"]) {
			const shown = notice(pattern) ?? "";
			expect(shown).toContain("may not be in effect");
			expect(shown).not.toContain('"-rf');
			expect(shown).not.toMatch(/[\p{Cc}\p{Cf}]/u);
		}
	});

	it("names no other spelling when none works", () => {
		expect(notice("scripts/*")).toBe(
			"A bash rule may not be in effect: it names more than the command, and senpi compares the command itself.",
		);
	});

	it.each([
		"*",
		"rm",
		"rm *",
		"rm*",
		"git push *",
		"git push",
		"git *",
		"deploy.sh",
		"npm run build*",
		"docker compose up*",
		"*secret*",
		"?m *",
	])("%s can match and stays silent", (pattern) => {
		expect(notice(pattern)).toBeUndefined();
	});

	it("an allow and a rule under another name stay silent", () => {
		expect(notice("rm -rf *", "allow")).toBeUndefined();
		expect(notice("rm -rf *", "deny", "read")).toBeUndefined();
	});

	it("shows at the start for settings and the command line, once per rule", async () => {
		const lines = await noticesAtStart(
			{ bash: { "rm -rf *": "deny", "git push *": "deny" } },
			"bash:./deploy.sh=deny",
		);
		expect(lines.filter((line) => line.includes("may not be in effect"))).toEqual([
			notice("rm -rf *"),
			notice("./deploy.sh"),
		]);
		expect(await noticesAtStart({ bash: { "rm *": "deny" } })).toEqual([]);
	});
});
