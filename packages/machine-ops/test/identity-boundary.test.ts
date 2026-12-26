import { randomBytes } from "node:crypto";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_LIMITS, IdentityOutputStream, redactIdentityText } from "../src/index.ts";
import { identityWalk, identityWalkWithMounts, mountedIdentityAliases } from "../src/files/identity-walk.ts";
import { createLocalMachineOps } from "../src/local.ts";
import { createInProcessHolderLink } from "../src/process/in-process-holder.ts";
import type { OpContext } from "../src/types.ts";

const ctx: OpContext = {
	scope: { id: "fixture" },
	principal: { kind: "local-session", id: "test" },
	signal: new AbortController().signal,
	limits: DEFAULT_LIMITS,
	policy: {},
};
const fake = "X".repeat(43);
let home: string;
let identity: string;
const ops = createLocalMachineOps({ holder: createInProcessHolderLink() });

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "identity-boundary-"));
	vi.stubEnv("HOME", home);
	vi.stubEnv("XDG_CONFIG_HOME", join(home, "config"));
	vi.stubEnv("OMO_DEVICE_SERVICE_STATE_DIR", join(home, "state"));
	mkdirSync(join(home, ".omo/sub"), { recursive: true });
	identity = join(home, ".omo/device-identity.json");
	writeFileSync(identity, JSON.stringify({ signing: fake, label: "fixture" }));
	symlinkSync(identity, join(home, "link"));
	linkSync(identity, join(home, "hard"));
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});

describe("file effects refuse the identity before exposing bytes or metadata", () => {
	it.each([".omo/device-identity.json", "link", "hard", ".omo/sub/../device-identity.json"])("%s", async (alias) => {
		const path = `${home}/${alias}`;
		for (const effect of [
			() => ops.files.read({ path }, ctx),
			() => ops.files.read({ path, offset: 1, limitBytes: 3 }, ctx),
			() => ops.files.stat({ path }, ctx),
			() => ops.files.list({ path }, ctx),
			() => ops.files.glob({ cwd: path, pattern: "*" }, ctx),
			() => ops.files.grep({ path, pattern: "fixture" }, ctx),
			() => ops.files.edit({ path, exact: "fixture", replacement: "changed" }, ctx),
			() => ops.files.write({ path, bytes: new Uint8Array() }, ctx),
		]) {
			// Assert on the error only: a regression cannot dump fixture bytes into the test log.
			const reason = await effect().then(
				() => undefined,
				(error: Error) => error.message,
			);
			expect(reason).toBe(`IDENTITY_FILE_REFUSED ${identity}`);
		}
	});

	it("uses the existing real parent for a missing vault target", async () => {
		const config = join(home, "config");
		mkdirSync(config);
		symlinkSync(config, join(home, "alias-config"), "dir");
		await expect(
			ops.files.write(
				{
					path: join(home, "alias-config/typevault/identity.json"),
					bytes: new Uint8Array(),
					createParentDirs: true,
				},
				ctx,
			),
		).rejects.toThrow("IDENTITY_FILE_REFUSED");
	});
	it.each([
		"device-identity.pending",
		"device-identity.json.bak",
		"device-identity.json.123.tmp",
		"device-identity.json.rotated.1",
	])("refuses %s and its unrelated hard link", async (name) => {
		const original = join(home, ".omo", name),
			alias = join(home, "archived");
		writeFileSync(original, "{}");
		linkSync(original, alias);
		for (const path of [original, alias])
			await expect(ops.files.stat({ path }, ctx)).rejects.toThrow("IDENTITY_FILE_REFUSED");
	});
});

describe("ordinary file operations keep their filesystem semantics", () => {
	it("walks safe descendants of shared .omo while refusing identity material", async () => {
		const root = join(home, ".omo/memory/agents/a/repo"),
			notes = join(root, "notes/x.md");
		mkdirSync(dirname(notes), { recursive: true });
		writeFileSync(notes, "ordinary-memory-note");
		const listing = await ops.files.list({ path: root }, ctx);
		expect(listing.entries.map((entry) => entry.name)).toEqual(["notes"]);
		const glob = await ops.files.glob({ cwd: root, pattern: "**/*" }, ctx);
		expect(glob.entries.map((entry) => entry.path.replace(/[\\/]+$/, ""))).toEqual([join(root, "notes"), notes]);
		const grep = await ops.files.grep({ path: root, pattern: "ordinary-memory-note" }, ctx);
		expect(grep.matches.map((match) => match.path)).toEqual([notes]);
	});

	it("does not return a symlink to identity material from a shared .omo walk", async () => {
		const root = join(home, ".omo/memory/agents/a/repo"),
			notes = join(root, "notes.md"),
			alias = join(root, "identity-link");
		mkdirSync(root, { recursive: true });
		writeFileSync(notes, "ordinary-memory-note");
		symlinkSync(identity, alias);
		const listing = await ops.files.list({ path: root }, ctx);
		expect(listing.entries.map((entry) => entry.name)).toEqual(["notes.md"]);
		const glob = await ops.files.glob({ cwd: root, pattern: "*" }, ctx);
		expect(glob.entries.map((entry) => entry.path)).toEqual([notes]);
		const grep = await ops.files.grep({ path: root, pattern: "fixture" }, ctx);
		expect(grep.matches).toEqual([]);
		await expect(ops.files.read({ path: alias }, ctx)).rejects.toThrow("IDENTITY_FILE_REFUSED");
	});

	it("fails closed when a shared .omo walk discovers a hard link to identity material", async () => {
		const root = join(home, ".omo/memory/agents/a/repo"),
			alias = join(root, "identity-hard-link");
		mkdirSync(root, { recursive: true });
		linkSync(identity, alias);
		await expect(ops.files.grep({ path: root, pattern: "fixture" }, ctx)).rejects.toThrow("IDENTITY_FILE_REFUSED");
		await expect(ops.files.read({ path: alias }, ctx)).rejects.toThrow("IDENTITY_FILE_REFUSED");
	});

	// senpi#9375: walking $HOME or the shared .omo parent omits identity files, rotations and dedicated roots.
	it("walks $HOME and shared .omo while omitting every identity file and dedicated root", async () => {
		rmSync(join(home, "link"));
		rmSync(join(home, "hard"));
		const notes = join(home, ".omo/memory/agents/a/repo/notes.md");
		mkdirSync(dirname(notes), { recursive: true });
		mkdirSync(join(home, ".omo/device-service"));
		writeFileSync(notes, "fixture");
		writeFileSync(join(home, ".omo/device-identity.json.rotated.1"), "fixture");
		writeFileSync(join(home, ".omo/device-service/device-identity.json"), "fixture");
		for (const root of [home, join(home, ".omo")]) {
			const grep = await ops.files.grep({ path: root, pattern: "fixture" }, ctx);
			expect(grep.matches.map((match) => match.path)).toEqual([notes]);
			const glob = await ops.files.glob({ cwd: root, pattern: "**/*" }, ctx);
			const paths = glob.entries.map((entry) => entry.path.replace(/[\\/]+$/, ""));
			expect(paths).toContain(notes);
			expect(paths.filter((path) => /device-identity|device-service/.test(path))).toEqual([]);
		}
		const listing = await ops.files.list({ path: join(home, ".omo") }, ctx);
		expect(listing.entries.map((entry) => entry.name).sort()).toEqual(["memory", "sub"]);
	});

	it("refuses a walk rooted at the identity file itself", async () => {
		await expect(identityWalk(identity)).rejects.toThrow("IDENTITY_FILE_REFUSED");
	});

	it("keeps a symlinked HOME walkable when service state resolves to shared .omo", async () => {
		const aliasParent = mkdtempSync(join(tmpdir(), "identity-boundary-alias-"));
		const aliasHome = join(aliasParent, "home");
		try {
			symlinkSync(home, aliasHome);
			const note = join(home, ".omo/memory/note.md");
			mkdirSync(dirname(note), { recursive: true });
			writeFileSync(note, "ordinary-memory-note");
			vi.stubEnv("HOME", aliasHome);
			vi.stubEnv("OMO_DEVICE_SERVICE_STATE_DIR", join(home, ".omo"));
			const grep = await ops.files.grep({ path: join(aliasHome, ".omo"), pattern: "ordinary-memory-note" }, ctx);
			expect(grep.matches.map((match) => match.path)).toEqual([join(aliasHome, ".omo/memory/note.md")]);
		} finally {
			rmSync(aliasParent, { recursive: true, force: true });
		}
	});

	// oh-my-openagent#17576 runs memory worktrees through a bind mount of a .omo descendant.
	it.skipIf(process.platform === "win32")(
		"bind mounts expose ordinary .omo descendants but never dedicated roots or identity files",
		async () => {
			const real = realpathSync(home);
			const table = [
				"1 0 8:1 / / rw - ext4 x rw",
				`2 1 8:1 ${real} /alias-home rw - ext4 x rw`,
				`3 1 8:1 ${real}/.omo/memory/agents/a/repo /worktree rw - ext4 x rw`,
				`4 1 8:1 ${real}/.omo/device-service /service rw - ext4 x rw`,
			].join("\n");
			const worktree = await identityWalkWithMounts("/worktree", table);
			expect(worktree.hidden("/worktree/notes.md")).toBe(false);
			await expect(identityWalkWithMounts("/service", table)).rejects.toThrow("IDENTITY_FILE_REFUSED");
			const aliasHome = await identityWalkWithMounts("/alias-home", table);
			expect(aliasHome.hidden("/alias-home/.omo/memory/agents/a/repo/notes.md")).toBe(false);
			expect(aliasHome.hidden("/alias-home/.omo/device-identity.json")).toBe(true);
			expect(aliasHome.hidden("/alias-home/.omo/device-service")).toBe(true);
			expect(aliasHome.globs).toContain("/.omo/device-identity.json");
			expect(aliasHome.files).toContain("/alias-home/.omo/device-identity.json");
		},
	);
	it.skipIf(process.platform !== "linux")(
		"maps bind roots and submounts without excluding an unrelated sibling mount",
		() => {
			const table = [
				"1 0 8:1 / / rw - ext4 x rw",
				"2 1 8:1 /home/u /alias-home rw - ext4 x rw",
				"3 1 8:1 /home/u/.omo/child /alias-child rw - ext4 x rw",
				"4 1 8:1 /home/unrelated /unrelated rw - ext4 x rw",
			].join("\n");
			expect(mountedIdentityAliases(["/home/u/.omo"], table).sort()).toEqual(["/alias-child", "/alias-home/.omo"]);
		},
	);
	it("list, glob and grep omit the protected subtree but keep its ordinary namesake", async () => {
		const root = join(home, "walk"),
			privateDir = join(root, "nested/private[1]");
		vi.stubEnv("OMO_DEVICE_SERVICE_STATE_DIR", privateDir);
		mkdirSync(privateDir, { recursive: true });
		mkdirSync(join(root, "other/private[1]"), { recursive: true });
		for (const f of [".gitignore", ".ignore", ".fdignore", "not-for-discovery"])
			writeFileSync(join(privateDir, f), "fixture-marker\n");
		writeFileSync(join(root, "other/private[1]/visible"), "fixture-marker\n");
		const listing = await ops.files.list({ path: join(root, "nested") }, ctx);
		expect(listing.entries).toHaveLength(0);
		const names = (await ops.files.glob({ cwd: root, pattern: "*" }, ctx)).entries.map((e) =>
			e.path.replaceAll("\\", "/"),
		);
		expect(names.some((n) => n.includes("nested/private[1]"))).toBe(false);
		expect(names.some((n) => n.endsWith("other/private[1]/visible"))).toBe(true);
		const grep = await ops.files.grep({ path: root, pattern: "fixture-marker" }, ctx);
		expect(grep.matches.map((m) => m.path)).toEqual([join(root, "other/private[1]/visible")]);
	});
	it("preserves unrelated names, contents and distinct case variants", async () => {
		const path = join(home, "device-identity.json");
		writeFileSync(path, "ordinary");
		expect(Buffer.from((await ops.files.read({ path }, ctx)).bytes).toString()).toBe("ordinary");
		expect((await ops.files.stat({ path }, ctx)).size).toBe(8);
		expect((await ops.files.grep({ path, pattern: "ordinary" }, ctx)).matches.length).toBe(1);
		const variant = join(home, ".omo/DEVICE-IDENTITY.JSON");
		if (statSync(variant, { throwIfNoEntry: false })) {
			await expect(ops.files.stat({ path: variant }, ctx)).rejects.toThrow("IDENTITY_FILE_REFUSED");
		} else {
			writeFileSync(variant, "different");
			expect((await ops.files.stat({ path: variant }, ctx)).size).toBe(9);
		}
	});
});

describe("shell output is redacted before capture and callbacks", () => {
	it("streams a large listing without replacing the record or changing unrelated bytes", () => {
		const row = '{"Key":"ordinary/photo.jpg","Size":12345678901234567890}';
		const input = '{"items":[' + Array(76000).fill(row).join(",") + '],"signing":"' + fake + '"}\n';
		const filter = new IdentityOutputStream();
		const output: string[] = [];
		for (let off = 0; off < input.length; off += 16384) output.push(filter.push(input.slice(off, off + 16384)));
		output.push(filter.finish());
		expect(output.join("") === input.replace(fake, "[REDACTED]")).toBe(true);
	});
	it("streams a large ordinary scalar before a private field without losing either boundary", () => {
		const input = JSON.stringify({ payload: "x".repeat(5 * 1024 * 1024), signing: fake, count: 7 });
		const stream = new IdentityOutputStream();
		let clean = "";
		for (let i = 0; i < input.length; i += 65536) clean += stream.push(input.slice(i, i + 65536));
		clean += stream.finish();
		expect(clean === input.replace(fake, "[REDACTED]")).toBe(true);
	});
	it.each([
		"cat .omo/device-identity.json",
		"cp .omo/device-identity.json copy && cat copy",
		`python3 -c "import json; print(json.load(open('.omo/device-identity.json')))"`,
	])("%s", async (command) => {
		let streamed = "";
		const result = await ops.process.exec(
			{
				command,
				cwd: home,
				onOutput: (chunk) => {
					streamed += Buffer.from(chunk).toString();
				},
			},
			ctx,
		);
		expect(result.exitCode).toBe(0);
		for (const output of [streamed, Buffer.from(result.stdout).toString()]) {
			expect(output.includes(fake)).toBe(false);
			expect(output.includes("[REDACTED]") && output.includes("fixture")).toBe(true);
		}
	});
	it("does not release an identity value at any chunk split, and preserves generic keys", () => {
		const text = JSON.stringify({ signing: fake, key: fake, sk: fake, Key: "photos/file.jpg" });
		for (let cut = 0; cut <= text.length; cut++) {
			const redactor = new IdentityOutputStream();
			const first = redactor.push(text.slice(0, cut));
			const clean = first + redactor.push(text.slice(cut)) + redactor.finish();
			expect(clean === JSON.stringify({ signing: "[REDACTED]", key: fake, sk: fake, Key: "photos/file.jpg" })).toBe(
				true,
			);
		}
	});
});

describe("streamed output holds only a tail that can still become a masked value", () => {
	it("shows a later line in the same push after an unclosed brace", () => {
		const stream = new IdentityOutputStream();
		let shown = stream.push("env = {\n");
		for (let i = 0; i < 20; i++) shown += stream.push(`listening step ${i}\n`);
		const ready = stream.push("READY\n");
		expect(ready).toBe("READY\n");
		expect(shown + ready).toBe(
			`env = {\n${Array.from({ length: 20 }, (_, i) => `listening step ${i}\n`).join("")}READY\n`,
		);
	});
	it("never hides or replaces a long run after an apostrophe inside an open object", () => {
		const stream = new IdentityOutputStream();
		const lines = ["env = {\n", "it's starting\n"];
		for (let i = 0; i < 100000; i++) lines.push(`2026-11-26T20:00:00Z INFO step ${i} {"ok":true,"n":${i}}\n`);
		let shown = "";
		for (const line of lines) {
			const out = stream.push(line);
			expect(out).toBe(line);
			shown += out;
		}
		expect(shown + stream.finish()).toBe(lines.join(""));
	});
	it("shows every row of an open JSON object as it streams", () => {
		const stream = new IdentityOutputStream();
		expect(stream.push('{"rows":[')).toBe('{"rows":[');
		for (let i = 0; i < 200; i++) {
			const row = `{"id":${i},"name":"row ${i}"},`;
			expect(stream.push(row)).toBe(row);
		}
	});
	it("releases an undecided human credential masked, never dropped", () => {
		const open = '{"kind":"human","v":1,"name":"x","secretKey":"fixture-password","log":"';
		const stream = new IdentityOutputStream();
		let shown = stream.push(open);
		for (let i = 0; i < 4000; i++) shown += stream.push(`line of ordinary output ${i}\\n`);
		expect(shown.includes("fixture-password")).toBe(false);
		expect(shown.includes("line of ordinary output 3000")).toBe(true);
		const end = stream.push("tail") + stream.finish();
		expect((shown + end).includes("fixture-password")).toBe(false);
		expect((shown + end).endsWith("tail")).toBe(true);
	});
	it("masks the additional encodings at every split position", () => {
		const secret = randomBytes(32).toString("base64url");
		const record = JSON.stringify({ v: 1, signing: secret, ek: "public" });
		let nested = record;
		for (let i = 0; i < 5; i++) nested = JSON.stringify({ stdout: nested });
		const shapes = [
			`v: 1\nsigning: ${secret}\n`,
			`signing\t${secret}\n`,
			`export SIGNING="${secret}"\nexport SEALING='${secret}'\n`,
			`{"sign\\u0069ng":"${secret}"}\n`,
			nested,
		];
		for (const shape of shapes) {
			const whole = redactIdentityText(shape);
			expect(whole.includes(secret.slice(0, 12))).toBe(false);
			expect(whole.includes("[REDACTED]")).toBe(true);
			for (let cut = 0; cut <= shape.length; cut++) {
				const stream = new IdentityOutputStream();
				const first = stream.push(shape.slice(0, cut));
				expect(first.includes(secret.slice(0, 12))).toBe(false);
				expect(first + stream.push(shape.slice(cut)) + stream.finish()).toBe(whole);
			}
		}
	});
});

describe("an idle pause decides the same values as the whole text", () => {
	const value = randomBytes(32).toString("base64");
	const fields = Array.from({ length: 8 }, (_, i) => `"field${i}":"ordinary public value ${i}"`).join(",");
	const record = `{"kind":"human","v":1,${fields},"secretKey":"${value}"}`;
	const pretty = JSON.stringify(JSON.parse(record), null, 2);
	const split = (text: string, at: string, offset: number) => {
		const cut = text.indexOf(at) + offset;
		return [text.slice(0, cut), text.slice(cut)];
	};
	it.each([
		["a partial key before the pause", ...split(record, '"secretKey"', 5)],
		["a pretty-printed record", ...split(pretty, '"secretKey"', 5)],
		["the whole key before the pause", ...split(record, '"secretKey"', 11)],
		["a separator of 60 spaces", `signing${" ".repeat(60)}`, `: ${value}\n`],
		["a separator of 200 spaces", `signing${" ".repeat(200)}`, `: ${value}\n`],
	])("%s", (_name, before, after) => {
		const stream = new IdentityOutputStream();
		const output = stream.push(before) + stream.flushIdle() + stream.push(after) + stream.finish();
		expect(output).toBe(redactIdentityText(before + after));
		if (before.length < 200) expect(output.includes(value)).toBe(false);
	});
	it("keeps a separator of 1,100 spaces consistent without a pause", () => {
		const text = `signing${" ".repeat(1100)}: ${value}\n`;
		const stream = new IdentityOutputStream();
		expect(stream.push(text.slice(0, 1107)) + stream.push(text.slice(1107)) + stream.finish()).toBe(
			redactIdentityText(text),
		);
	});
	it("returns the held tail at exit with its original bytes", async () => {
		const text = '{"secretKey":"x","label":"한글"';
		let streamed = Buffer.alloc(0);
		const result = await ops.process.exec(
			{
				command: `printf '%s' '${text}'`,
				cwd: home,
				onOutput: (chunk) => {
					streamed = Buffer.concat([streamed, Buffer.from(chunk)]);
				},
			},
			ctx,
		);
		// The undecided credential is released masked; every other byte is the child's own.
		const expected = text.replace('"x"', '"[REDACTED]"');
		expect(streamed.toString("utf8")).toBe(expected);
		expect(Buffer.from(result.stdout).toString("utf8")).toBe(expected);
	});
});
