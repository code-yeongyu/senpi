import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { expect, it, vi } from "vitest";
import { SessionStatusStream } from "../../../src/modes/rpc/session-status-stream.ts";
import * as git from "../../../src/modes/rpc/session-worktree.ts";
import { sessionWorktrees } from "../../../src/modes/rpc/session-worktree.ts";
import { dataOf, statusHost } from "../rpc-session-status-support.ts";

// senpi#8879: prove the first pushed status and both observe methods share the same metadata.
it("lists a linked worktree and its branch on both snapshots and the first open event", async () => {
	const host = await statusHost({ deadlineMs: 20_000 });
	try {
		const root = await realpath(host.cwd);
		const cwd = join(root, "src");
		const admin = join(host.agentDir, "worktrees", "linked");
		await mkdir(cwd);
		await mkdir(admin, { recursive: true });
		await writeFile(join(root, ".git"), `gitdir: ${relative(root, admin)}\n`);
		const head = join(admin, "HEAD");
		await writeFile(head, "ref: refs/heads/feat/x\n");
		const owner = host.client("owner");
		const observer = host.client("observer");
		const list = async () => dataOf(await observer.request({ type: "list_sessions", observe: true })).sessions;
		const subscribe = async () => dataOf(await observer.request({ type: "subscribe_sessions" }));
		const subscription = await subscribe();
		const opened = dataOf(await owner.request({ type: "open_session", cwd }));
		const event = await observer.waitFor(
			(record) =>
				record.type === "session_status" &&
				record.subscriptionId === subscription.subscriptionId &&
				record.sessionId === opened.sessionId,
		);
		const location = { worktree: root, branch: "feat/x" };
		expect(event).toMatchObject(location);
		expect(await list()).toMatchObject([location]);
		expect((await subscribe()).snapshot).toMatchObject([location]);
		await writeFile(head, "ref: refs/heads/next\n");
		expect((await subscribe()).snapshot).toMatchObject([{ ...location, branch: "next" }]);
		expect(await list()).toMatchObject([{ ...location, branch: "next" }]);

		await writeFile(head, `${"a".repeat(40)}\n`);
		const detached = await list();
		expect(detached).toMatchObject([{ worktree: root }]);
		expect(detached).not.toMatchObject([expect.objectContaining({ branch: expect.anything() })]);
		expect((await subscribe()).snapshot).not.toMatchObject([expect.objectContaining({ branch: expect.anything() })]);
		await rm(join(root, ".git"));
		expect(await list()).not.toMatchObject([expect.objectContaining({ worktree: expect.anything() })]);
	} finally {
		await host[Symbol.asyncDispose]();
	}
});

it("resolves a shared checkout and respects nested checkouts, invalid markers and disappearing directories", async () => {
	const root = await realpath(await mkdtemp(join(tmpdir(), "worktree-listing-")));
	try {
		const first = join(root, "first");
		const second = join(root, "second");
		const nested = join(second, "nested");
		const missing = join(root, "missing");
		const broken = join(root, "broken");
		const head = join(root, ".git", "HEAD");
		await mkdir(join(root, ".git"));
		await mkdir(first);
		await mkdir(join(nested, ".git"), { recursive: true });
		await mkdir(broken);
		await writeFile(head, "ref: refs/heads/team/main\n");
		await writeFile(join(nested, ".git", "HEAD"), "b".repeat(64));
		await writeFile(join(broken, ".git"), "not a git pointer");
		const locations = await sessionWorktrees([first, first, second, nested, missing, broken]);
		expect(locations.size).toBe(5);
		expect(locations.get(first)).toEqual({ worktree: root, branch: "team/main" });
		expect(locations.get(first)).toBe(locations.get(second));
		expect(locations.get(nested)).toEqual({ worktree: nested });
		expect(locations.get(missing)).toEqual({});
		expect(locations.get(broken)).toEqual({});
		for (const invalid of ["ref: refs/heads/../a", "ref: refs/heads/one\nmore", "x".repeat(8192)]) {
			await writeFile(head, invalid);
			expect((await sessionWorktrees([first])).get(first)).toEqual({});
		}
		await writeFile(head, "ref: refs/heads/.invalid\n");
		expect((await sessionWorktrees([first])).get(first)).toEqual({ worktree: root });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("keeps the last completed observation across concurrent requests and forgets retired handles", async () => {
	const cwd = tmpdir();
	const entry = { state: "open", kind: "interactive", cwd, attachments: 1, context: {} } as const;
	const stream = new SessionStatusStream({ enqueue: () => true, pendingQuestions: () => 0 });
	stream.setSource({ sessionIds: () => ["s"], entryView: () => entry, view: () => ({ entry }) });
	const options = {
		selector: { kind: "all" },
		includeWorkers: false,
		includeContext: false,
		mirror: { kind: "none" },
		effects: false,
	} as const;
	const snapshot = () => {
		const sub = stream.subscribe("c", options);
		stream.unsubscribe("c", sub.subscriptionId);
		return sub.snapshot[0];
	};
	const read = vi.spyOn(git, "sessionWorktrees");
	const begin = () => {
		const result = Promise.withResolvers<Map<string, git.SessionWorktree>>();
		read.mockReturnValueOnce(result.promise);
		const done = stream.prepareSnapshot(options);
		return async (branch: string) => {
			result.resolve(new Map([[cwd, { worktree: cwd, branch }]]));
			await done;
		};
	};
	try {
		const first = begin();
		const second = begin();
		await first("first");
		expect(snapshot()?.branch).toBe("first");
		const third = begin();
		await third("third");
		await second("second");
		expect(snapshot()?.branch).toBe("third");
		const last = begin();
		stream.forget("s");
		await last("gone");
		expect(snapshot()).not.toHaveProperty("worktree");
	} finally {
		read.mockRestore();
	}
});

it("clears stale metadata supplied by an older listing when the checkout has disappeared", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "removed-checkout-"));
	await rm(cwd, { recursive: true });
	const stream = new SessionStatusStream({ enqueue: () => true, pendingQuestions: () => 0 });
	const rows = await stream.observeWorktrees([{ sessionId: "s", cwd, worktree: cwd, branch: "gone" }]);
	expect(rows).toStrictEqual([{ sessionId: "s", cwd }]);
});
