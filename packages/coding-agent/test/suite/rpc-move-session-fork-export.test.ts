/**
 * A fork onto another device (senpi#7457): the receiver gets a new session with the history so far, and the original
 * stays open and writable where it is. Two in-process hosts stand in for the two devices.
 */
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { getDefaultSessionDir, SessionManager } from "../../src/core/session-manager.ts";
import { dropOldForks } from "../../src/modes/rpc/session-move-commands.ts";
import { opened } from "./rpc-inprocess-host-metrics.ts";
import { createInProcessRig } from "./rpc-inprocess-host-support.ts";
import { customTypes, devices, hostAndRelease, type MoveFields, move } from "./rpc-move-session-support.ts";
import { SESSION_ID } from "./session-move-fixture.ts";

const FORK_ID = "fork-7457";
const MOVE_ID = "move-7457";

type Exported = { bundle_dir: string; session_id: string; inline_files?: unknown[] };

const sessionFiles = (cwd: string, agentDir: string) =>
	readdirSync(getDefaultSessionDir(cwd, agentDir)).filter((name) => name.endsWith(".jsonl"));

const say = (file: string, content: string) =>
	SessionManager.open(file).appendMessage({ role: "user", content, timestamp: 9 });

const lines = (file: string): Record<string, unknown>[] =>
	readFileSync(file, "utf8")
		.trimEnd()
		.split("\n")
		.map((line) => JSON.parse(line));

async function twoDevices() {
	const fixture = await devices();
	const a = createInProcessRig(fixture.agentA);
	const b = createInProcessRig(fixture.agentB);
	const exportFork = (fields: Partial<MoveFields> = {}) =>
		move(a, {
			op: "export",
			sessionPath: fixture.sessionPath,
			moveId: MOVE_ID,
			target: "device-b",
			forkSessionId: FORK_ID,
			...fields,
		});
	const importFork = (bundle: Record<string, unknown>, cwd = fixture.repoB) =>
		move(b, { op: "import", cwd, from: "device-a", ...bundle });
	return {
		...fixture,
		a,
		b,
		exportFork,
		importFork,
		async [Symbol.asyncDispose]() {
			await a[Symbol.asyncDispose]();
			await b[Symbol.asyncDispose]();
		},
	};
}

describe("a session forked onto another device (senpi#7457)", () => {
	it("#given an open session #when it is exported as a fork #then only the receiver gets a new session", async () => {
		await using rig = await twoDevices();
		const { a, b, repoA, repoB, agentA, agentB, sessionPath } = rig;
		opened(await a.open("conn-a", { cwd: repoA, sessionPath, retain_on_disconnect: true }), 0);
		const before = readFileSync(sessionPath, "utf8");
		const beside = readdirSync(dirname(sessionPath));
		await move(b, { op: "prepare", moveId: MOVE_ID });

		const exported = await rig.exportFork();
		expect(exported).toMatchObject({ success: true, data: { move_id: MOVE_ID, session_id: FORK_ID, files: 1 } });
		expect(readFileSync(sessionPath, "utf8")).toBe(before);
		expect(readdirSync(dirname(sessionPath))).toEqual(beside);

		const { bundle_dir: bundleDir } = exported.data as Exported;
		const imported = await rig.importFork({ bundleDir });
		expect(imported).toMatchObject({ success: true, data: { session_id: FORK_ID } });
		const onB = (imported.data as { session_path: string }).session_path;
		expect(sessionFiles(repoB, agentB)).toHaveLength(1);
		expect(readFileSync(onB, "utf8")).toContain("remember 42");
		expect(readFileSync(onB, "utf8")).not.toContain(sessionPath);
		expect(() => say(onB, "typed on B")).not.toThrow();

		const finish = { op: "finish", sessionPath, moveId: MOVE_ID, forkSessionId: FORK_ID };
		await move(a, { ...finish, answer: { state: "receiving" } });
		expect(existsSync(bundleDir)).toBe(true);
		expect(await move(a, { ...finish, answer: { state: "accepted" } })).toMatchObject({
			success: true,
			data: { ownership: "writable", held_this_move: false },
		});
		expect(existsSync(bundleDir)).toBe(false);
		expect(sessionFiles(repoA, agentA)).toEqual([expect.stringContaining(SESSION_ID)]);
		expect(customTypes(sessionPath)).toEqual([]);
		expect(readFileSync(sessionPath, "utf8")).toBe(before);
	});

	it("carries the conversation, not the waiting input or the approval mode, and keeps it one chain", async () => {
		await using rig = await twoDevices();
		const { b, sessionPath } = rig;
		const entry = (id: string, parentId: string, fields: object) =>
			`${JSON.stringify({ id, parentId, timestamp: "2026-10-19T00:00:02.000Z", ...fields })}\n`;
		const waiting = { type: "custom", customType: "pending_input_transition", data: { text: "still waiting" } };
		const mode = { type: "custom", customType: "permission_mode", data: { preset: "full-access" } };
		const later = { type: "message", message: { role: "user", content: "after both", timestamp: 2 } };
		appendFileSync(
			sessionPath,
			entry("p1", "u1", waiting) + entry("m1", "p1", mode) + entry("u2", "m1", later) + entry("p2", "u2", waiting),
		);
		await move(b, { op: "prepare", moveId: MOVE_ID });

		const { bundle_dir: bundleDir } = (await rig.exportFork()).data as Exported;
		const forked = lines(join(bundleDir, "files", "session.jsonl"));
		expect(forked.map(({ id, parentId }) => [id, parentId])).toEqual([
			[FORK_ID, undefined],
			["r1", null],
			["u1", "r1"],
			["u2", "u1"],
		]);
		const imported = await rig.importFork({ bundleDir });
		const context = await SessionManager.open(
			(imported.data as { session_path: string }).session_path,
		).buildSessionContext();
		expect(JSON.stringify(context.messages)).toMatch(/remember 42.*after both/);
		expect(readFileSync(sessionPath, "utf8")).toContain("still waiting");
	});

	it.each([
		[
			"a turn follows",
			[{ type: "message", message: { role: "user", content: "kept word for word", timestamp: 3 } }],
			"k1",
		],
		["nothing of the conversation follows", [], "c1"],
	])("keeps what a compaction kept from an entry on that stays behind, when %s", async (_when, tail, firstKept) => {
		await using rig = await twoDevices();
		const { b, sessionPath } = rig;
		const mode = { type: "custom", customType: "permission_mode", data: { preset: "full-access" } };
		const waiting = { type: "custom", customType: "pending_input_transition", data: { text: "still waiting" } };
		const compaction = { type: "compaction", summary: "what came before", firstKeptEntryId: "m1", tokensBefore: 9 };
		const rows = [
			["m1", mode],
			["p1", waiting],
			...tail.map((row) => ["k1", row] as const),
			["c1", compaction],
		] as const;
		let parentId = "u1";
		for (const [id, fields] of rows) {
			appendFileSync(
				sessionPath,
				`${JSON.stringify({ id, parentId, timestamp: "2026-10-19T00:00:02.000Z", ...fields })}\n`,
			);
			parentId = id;
		}
		const textOf = async (file: string) =>
			JSON.stringify((await SessionManager.open(file).buildSessionContext()).messages.map((message) => message));
		const original = await textOf(sessionPath);
		await move(b, { op: "prepare", moveId: MOVE_ID });

		const { bundle_dir: bundleDir } = (await rig.exportFork()).data as Exported;
		expect(lines(join(bundleDir, "files", "session.jsonl")).at(-1)).toMatchObject({
			id: "c1",
			firstKeptEntryId: firstKept,
		});
		const imported = await rig.importFork({ bundleDir });
		const forked = await textOf((imported.data as { session_path: string }).session_path);
		expect(forked).toContain("what came before");
		expect(forked.includes("kept word for word")).toBe(tail.length > 0);
		expect(forked).toBe(original);
	});

	it.each(["u1", null])(
		"opens where the person was, when they had gone back to %s and only changed the mode",
		async (back) => {
			await using rig = await twoDevices();
			const { b, sessionPath } = rig;
			const left = SessionManager.open(sessionPath);
			left.appendMessage({ role: "user", content: "the branch they left", timestamp: 3 });
			if (back === null) left.resetLeaf();
			else left.branch(back);
			left.appendCustomEntry("permission_mode", { preset: "full-access" });
			left.dispose();
			const messagesOf = async (file: string) => (await SessionManager.open(file).buildSessionContext()).messages;
			const original = await messagesOf(sessionPath);
			await move(b, { op: "prepare", moveId: MOVE_ID });

			const { bundle_dir: bundleDir } = (await rig.exportFork()).data as Exported;
			const imported = await rig.importFork({ bundleDir });
			const onB = (imported.data as { session_path: string }).session_path;
			expect(await messagesOf(onB)).toEqual(original);
			expect(JSON.stringify(original)).not.toContain("the branch they left");
			expect(readFileSync(onB, "utf8")).toContain("the branch they left");
		},
	);

	it("answers the same bundle again, also after the original went on, and lands one session", async () => {
		await using rig = await twoDevices();
		const { b, repoB, agentB, sessionPath } = rig;
		await move(b, { op: "prepare", moveId: MOVE_ID });
		const first = (await rig.exportFork({ inline: true })).data as Exported;
		say(sessionPath, "typed on A meanwhile");
		const second = (await rig.exportFork({ inline: true })).data as Exported;

		expect(second).toEqual(first);
		await rig.importFork({ files: first.inline_files });
		expect(await rig.importFork({ files: second.inline_files })).toMatchObject({ success: true });
		expect(sessionFiles(repoB, agentB)).toHaveLength(1);
	});

	it("leaves the texts of messages that still wait with the original (#10114)", async () => {
		await using rig = await twoDevices();
		const { b, sessionPath } = rig;
		const waits = { durableSessionId: SESSION_ID, state: "queued", prepared: { text: "typed and still waiting" } };
		SessionManager.open(sessionPath).appendCustomEntry("rpc_client_message_admission", waits);
		await move(b, { op: "prepare", moveId: MOVE_ID });

		const { bundle_dir: bundleDir } = (await rig.exportFork()).data as Exported;
		const forked = readFileSync(join(bundleDir, "files", "session.jsonl"), "utf8");
		expect(forked).toContain("remember 42");
		expect(forked).not.toContain("typed and still waiting");
	});

	it.each(["the same folder", "another project's folder"])(
		"lands no second session with an id that a session in %s has (#10114)",
		async (where) => {
			await using rig = await twoDevices();
			const { b, base, repoB, agentB } = rig;
			const cwd = where === "the same folder" ? repoB : join(base, "b", "elsewhere");
			mkdirSync(cwd, { recursive: true });
			const folder = getDefaultSessionDir(cwd, agentB);
			const header = { type: "session", version: 3, id: FORK_ID, timestamp: "2026-01-01T00:00:00.000Z", cwd };
			writeFileSync(join(folder, `2026-01-01T00-00-00-000Z_${FORK_ID}.jsonl`), `${JSON.stringify(header)}\n`);
			const before = sessionFiles(repoB, agentB);
			await move(b, { op: "prepare", moveId: MOVE_ID });
			const { bundle_dir: bundleDir } = (await rig.exportFork()).data as Exported;

			expect(await rig.importFork({ bundleDir })).toMatchObject({
				success: false,
				errorCode: "move_target_occupied",
			});
			expect(sessionFiles(repoB, agentB)).toEqual(before);
		},
	);

	it("answers no fork of another session under the same move and id (#10114)", async () => {
		await using rig = await twoDevices();
		const { repoA, agentA } = rig;
		await rig.exportFork();
		const other = SessionManager.create(repoA, getDefaultSessionDir(repoA, agentA));
		other.appendMessage({ role: "user", content: "another session", timestamp: 1 });
		const sessionPath = other.getSessionFile();
		if (sessionPath === undefined) throw new Error("the other session has no file");
		expect(await rig.exportFork({ sessionPath })).toMatchObject({ success: false, errorCode: "move_mismatch" });
	});

	it("drops a fork that nobody finished within a week, and keeps a younger one and a real move (#10114)", async () => {
		await using rig = await twoDevices();
		const { a, repoA, agentA, sessionPath } = rig;
		const outgoing = join(agentA, "session-moves", "outgoing");
		const records = join(agentA, "session-moves", "forks");
		await rig.exportFork({ moveId: "move-old", forkSessionId: "fork-old" });
		await rig.exportFork();
		const record = join(records, "move-old.json");
		const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 - 1).toISOString();
		writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, "utf8")), exportedAt: weekAgo }));
		mkdirSync(join(outgoing, "move-old.partial-1"));
		// The record of a fork whose place a real move took since.
		await hostAndRelease(a, repoA, sessionPath, "move-real");
		await move(a, { op: "export", sessionPath, moveId: "move-real", target: "device-b" });
		writeFileSync(
			join(records, "move-real.json"),
			JSON.stringify({ sessionFile: sessionPath, forkSessionId: "fork-real", exportedAt: weekAgo }),
		);

		await dropOldForks(agentA);

		expect(readdirSync(outgoing).sort()).toEqual([MOVE_ID, "move-real"]);
		expect(readdirSync(records)).toEqual([`${MOVE_ID}.json`]);
	});

	it.each([
		["empty", ""],
		["cut off", '{"sessionFile":"/a'],
		["of another shape", '{"exportedAt":"soon"}'],
	])("a record that is %s stops neither the next fork nor the tidying up (#10114)", async (_what, damaged) => {
		await using rig = await twoDevices();
		const { agentA } = rig;
		const outgoing = join(agentA, "session-moves", "outgoing");
		const records = join(agentA, "session-moves", "forks");
		await rig.exportFork({ moveId: "move-old", forkSessionId: "fork-old" });
		const old = join(records, "move-old.json");
		const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000 - 1);
		writeFileSync(old, JSON.stringify({ ...JSON.parse(readFileSync(old, "utf8")), exportedAt: weekAgo }));
		writeFileSync(join(records, "move-damaged.json"), damaged);
		writeFileSync(join(records, "move-damaged-long-ago.json"), damaged);
		utimesSync(join(records, "move-damaged-long-ago.json"), weekAgo, weekAgo);
		// A write in progress, and one whose host died long ago.
		for (const name of [".fork-now.tmp", ".fork-long-ago.tmp"]) writeFileSync(join(records, name), "");
		utimesSync(join(records, ".fork-long-ago.tmp"), weekAgo, weekAgo);

		expect(await rig.exportFork()).toMatchObject({ success: true });
		expect(readdirSync(outgoing)).toEqual([MOVE_ID]);
		expect(readdirSync(records).sort()).toEqual([".fork-now.tmp", `${MOVE_ID}.json`, "move-damaged.json"]);

		// The same fork is asked for again after its own record was damaged.
		writeFileSync(join(records, `${MOVE_ID}.json`), damaged);
		expect(await rig.exportFork()).toMatchObject({ success: true, data: { session_id: FORK_ID } });
	});

	it("keeps the receiver's checks: a folder of another repository lands nothing, and the original stays as it was", async () => {
		await using rig = await twoDevices();
		const { b, base, agentB, sessionPath } = rig;
		const before = readFileSync(sessionPath, "utf8");
		const { unrelatedRepo } = await import("./rpc-move-session-support.ts");
		const elsewhere = unrelatedRepo(join(base, "b", "other"));
		await move(b, { op: "prepare", moveId: MOVE_ID });
		const { bundle_dir: bundleDir } = (await rig.exportFork()).data as Exported;

		expect(await rig.importFork({ bundleDir }, elsewhere)).toMatchObject({
			success: false,
			errorCode: "move_repository_mismatch",
		});
		expect(sessionFiles(elsewhere, agentB)).toEqual([]);
		expect(readFileSync(sessionPath, "utf8")).toBe(before);
	});

	it.each([
		["the original's own id", { forkSessionId: SESSION_ID }, "invalid_move_request"],
		["an id that is no plain id", { forkSessionId: "../x" }, "invalid_move_request"],
		["queued input to take along", { droppedUserMessages: ["later"] }, "invalid_move_request"],
	])("refuses %s and writes nothing", async (_what, fields, errorCode) => {
		await using rig = await twoDevices();
		expect(await rig.exportFork(fields)).toMatchObject({ success: false, errorCode });
		expect(existsSync(join(rig.agentA, "session-moves", "outgoing", MOVE_ID))).toBe(false);
	});

	it("refuses a session file outside this host's session folder", async () => {
		await using rig = await twoDevices();
		const outside = join(rig.base, "copy.jsonl");
		copyFileSync(rig.sessionPath, outside);
		expect(await rig.exportFork({ sessionPath: outside })).toMatchObject({
			success: false,
			errorCode: "fork_source_not_local",
		});
	});

	it("neither replaces nor removes the bundle of a real move under the same move id", async () => {
		await using rig = await twoDevices();
		const { a, repoA, sessionPath } = rig;
		await hostAndRelease(a, repoA, sessionPath, MOVE_ID);
		const moved = await move(a, { op: "export", sessionPath, moveId: MOVE_ID, target: "device-b" });
		const { bundle_dir: bundleDir } = moved.data as Exported;
		const manifest = readFileSync(join(bundleDir, "manifest.json"), "utf8");
		const answer = { state: "accepted" };

		expect(await rig.exportFork()).toMatchObject({ success: false, errorCode: "move_mismatch" });
		const finish = { op: "finish", sessionPath, moveId: MOVE_ID, forkSessionId: FORK_ID, answer };
		expect(await move(a, finish)).toMatchObject({ success: false, errorCode: "move_mismatch" });
		expect(readFileSync(join(bundleDir, "manifest.json"), "utf8")).toBe(manifest);
	});
});
