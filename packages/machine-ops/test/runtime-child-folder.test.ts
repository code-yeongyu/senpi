import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { expect, it } from "vitest";
import { realpathOutOfProcess } from "../src/files/automount-realpath.ts";
import { lookUpHosts } from "../src/files/host-addresses.ts";
import { createLookupHelper } from "../src/files/lookup-helper.ts";

const RUNTIME_FOLDER = dirname(process.execPath);

it("starts helper processes in the runtime's own folder and resolves a relative path in this process's", async () => {
	const hosts = await lookUpHosts(["any"], {
		deadlineMs: 20_000,
		program: 'process.stdout.write(JSON.stringify(["any", { code: process.cwd() }]) + "\\n")',
	});
	expect(hosts.get("any")).toEqual({ code: RUNTIME_FOLDER });

	const asked: string[] = [];
	const answer = await realpathOutOfProcess("package.json", {
		deadlineMs: 20_000,
		command: (path) => {
			asked.push(path);
			return { command: process.execPath, args: ["-p", "JSON.stringify({ path: process.cwd() })"] };
		},
	});
	expect(answer).toEqual({ kind: "resolved", path: RUNTIME_FOLDER });
	expect(asked).toEqual([`${process.cwd()}/package.json`.replaceAll("/", process.platform === "win32" ? "\\" : "/")]);
});

// Windows itself folds `..` in the text, before it follows any link.
it.skipIf(process.platform === "win32")(
	"a relative path keeps its `..`, which only the kernel can follow behind a symlink",
	async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "dotdot-")));
		const before = process.cwd();
		try {
			mkdirSync(join(root, "elsewhere", "deep"), { recursive: true });
			writeFileSync(join(root, "elsewhere", "file"), "");
			mkdirSync(join(root, "here"));
			symlinkSync(join(root, "elsewhere", "deep"), join(root, "here", "link"), "junction");
			process.chdir(join(root, "here"));
			const wanted = { kind: "resolved", path: realpathSync.native(`link${sep}..${sep}file`) };

			expect(await realpathOutOfProcess(`link${sep}..${sep}file`, { deadlineMs: 20_000 })).toEqual(wanted);
			expect(
				await realpathOutOfProcess(`${root}${sep}here${sep}link${sep}..${sep}file`, { deadlineMs: 20_000 }),
			).toEqual(wanted);
		} finally {
			process.chdir(before);
			rmSync(root, { recursive: true, force: true });
		}
	},
);

it("the lookup helper starts there as well, whatever folder this process works in", async () => {
	const helper = createLookupHelper();
	const done = helper.use();
	try {
		// Asked for ".", the helper answers with the folder it runs in.
		expect(await helper.ask("canonical", ".", 0, () => false)).toBe(realpathSync.native(RUNTIME_FOLDER));
	} finally {
		done();
	}
});
