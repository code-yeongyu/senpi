import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	answerAutomountTriggersFrom,
	type MountView,
	UNMOUNTED_AUTOMOUNT,
} from "../../../machine-ops/src/files/automount-trigger.ts";
import {
	decideWithPathFacts,
	FACT_PENDING,
	PATH_FACT_DEADLINE_MS,
	PathFacts,
} from "../../src/core/extensions/builtin/permission-system/path-facts.ts";
import { realpathWithoutOpenWith } from "../../src/utils/realpath-without-open.ts";

// senpi#4565: a permission decision runs synchronously on the host thread and reads its filesystem answers from
// PathFacts; the facts are fetched off the thread, each bounded by a deadline.
const roots: string[] = [];
const restores: Array<() => void> = [];
afterEach(() => {
	for (const restore of restores.splice(0)) restore();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tree(): string {
	const root = mkdtempSync(join(tmpdir(), "senpi-path-facts-"));
	roots.push(root);
	mkdirSync(join(root, "real"));
	writeFileSync(join(root, "real", "file.txt"), "x");
	symlinkSync(join(root, "real"), join(root, "link"));
	return root;
}

const codeOf = (run: () => unknown): string | undefined => {
	try {
		run();
		return undefined;
	} catch (error) {
		return (error as { code?: string }).code;
	}
};

describe("PathFacts", () => {
	it("throws a pending code for a fact not fetched yet, then answers from the fetched one", async () => {
		// Given facts with nothing fetched
		const root = tree();
		const facts = new PathFacts();

		// When a reader asks, then the missing facts are fetched
		expect(codeOf(() => facts.readlink(join(root, "link")))).toBe(FACT_PENDING);
		expect(facts.incomplete).toBe(true);
		await facts.fetchMissing();

		// Then the reader gets the filesystem's answer, and a missing name its error code
		expect(facts.readlink(join(root, "link"))).toBe(join(root, "real"));
		expect(codeOf(() => facts.lstat(join(root, "nope")))).toBe(FACT_PENDING);
		await facts.fetchMissing();
		expect(codeOf(() => facts.lstat(join(root, "nope")))).toBe("ENOENT");
		expect(facts.lstatIfPresent(join(root, "nope"))).toBeUndefined();
	});

	it("records a fact whose fetch never settles as timed out at its deadline, on the virtual clock", async () => {
		// Given facts whose filesystem never answers (a mount that hangs), on fake timers
		vi.useFakeTimers();
		try {
			const facts = new PathFacts(() => new Promise(() => {}));
			codeOf(() => facts.lstat("/mnt/hung/x"));

			// When the fetch runs past the deadline
			const fetched = facts.fetchMissing();
			await vi.advanceTimersByTimeAsync(PATH_FACT_DEADLINE_MS);
			await fetched;

			// Then the reader gets a typed timeout, never a hang
			expect(codeOf(() => facts.lstat("/mnt/hung/x"))).toBe("ETIMEDOUT");
		} finally {
			vi.useRealTimers();
		}
	});

	it("converges a decision that walks a link one fact at a time", async () => {
		// Given a decision that needs lstat of the link, then its target, then a stat of the file under it
		const root = tree();
		let runs = 0;

		// When it is decided through the driver
		const answer = await decideWithPathFacts((facts) => {
			runs += 1;
			try {
				if (!facts.lstat(join(root, "link")).isSymbolicLink()) return "plain";
				const target = facts.readlink(join(root, "link"));
				return facts.stat(join(target, "file.txt")).isFile() ? "file through link" : "other";
			} catch (error) {
				return `error ${(error as { code?: string }).code}`;
			}
		});

		// Then it reaches the full answer after one fetch round per newly revealed fact
		expect(answer).toBe("file through link");
		expect(runs).toBe(4);
	});
});

// Every round re-runs the decision; what it works out from fetched facts and the automount view is kept for its later
// rounds, and never for another decision.
describe("PathFacts across one decision's rounds", () => {
	const never = (): Promise<MountView> => new Promise(() => {});
	const viewOf = (mounts: MountView["mounts"]): MountView => ({ mounts, aliases: new Map(), caseInsensitive: false });

	it("never repeats a walk that read a fact not fetched yet, so every walk of the last round ends at the target", async () => {
		// Given a decision that walks one path through a link three times in every round
		const root = tree();
		const throughLink = join(root, "link", "file.txt");

		// When it is decided through the driver
		const walks = await decideWithPathFacts((facts) =>
			[1, 2, 3].map(() => realpathWithoutOpenWith(throughLink, facts.walkIo)),
		);

		// Then none of them answers with an earlier round's guess
		expect(walks).toEqual([1, 2, 3].map(() => join(realpathSync(root), "real", "file.txt")));
	});

	it("walks again in the next decision, so a link re-pointed between decisions is followed", async () => {
		// Given a decision that followed a link
		const root = tree();
		mkdirSync(join(root, "other"));
		const walk = (facts: PathFacts): string => realpathWithoutOpenWith(join(root, "link", "file.txt"), facts.walkIo);
		const first = await decideWithPathFacts(walk);

		// When the link is re-pointed and the next decision walks it
		rmSync(join(root, "link"));
		symlinkSync(join(root, "other"), join(root, "link"));
		const next = await decideWithPathFacts(walk);

		// Then that decision follows the new target
		expect([first, next]).toEqual([
			join(realpathSync(root), "real", "file.txt"),
			join(realpathSync(root), "other", "file.txt"),
		]);
	});

	it("walks again when the automount view refuses a component a remembered walk passed, and when it stops", async () => {
		// Given a link walked over fetched facts while no automount trigger covers it
		const root = realpathSync(tree());
		const link = join(root, "link");
		const throughLink = join(link, "file.txt");
		const plain = viewOf([{ mountPoint: "/", type: "apfs" }]);
		restores.push(answerAutomountTriggersFrom(never, {}, { platform: "darwin", fallback: plain }));
		const facts = new PathFacts();
		const followed = await decideWithPathFacts(() => realpathWithoutOpenWith(throughLink, facts.walkIo), facts);

		// When the view makes the link an unmounted automount trigger, and then no longer does
		const trigger = viewOf([...plain.mounts, { mountPoint: link, type: "autofs" }]);
		const restorePlain = answerAutomountTriggersFrom(never, {}, { platform: "darwin", fallback: trigger });
		const refusedWalk = realpathWithoutOpenWith(throughLink, facts.walkIo);
		const refusedProbe = codeOf(() => facts.lstat(link));
		restorePlain();
		const followedAgain = realpathWithoutOpenWith(throughLink, facts.walkIo);

		// Then the same decision refuses it instead of answering from memory, and follows it again afterwards
		expect([followed, refusedWalk, refusedProbe, followedAgain]).toEqual([
			join(root, "real", "file.txt"),
			throughLink,
			UNMOUNTED_AUTOMOUNT,
			join(root, "real", "file.txt"),
		]);
	});

	it("never answers from a walk whose fact was fetched again since, as when two runs race on one decision's facts", async () => {
		// Given facts whose link answers anew on every fetch, each fetch released by the test, and no automount refusal
		restores.push(answerAutomountTriggersFrom(never, {}, { platform: "linux" }));
		const releaseLink: Array<(target: string) => void> = [];
		const facts = new PathFacts((kind, path) =>
			kind === "readlink"
				? new Promise((resolve) => releaseLink.push(resolve))
				: Promise.resolve({ isSymbolicLink: () => path === "/racing-link" }),
		);
		const walk = (): string => realpathWithoutOpenWith("/racing-link/x", facts.walkIo);
		walk();
		await facts.fetchMissing();
		walk();
		const firstFetch = facts.fetchMissing();
		walk();
		const secondFetch = facts.fetchMissing();

		// When the first fetch lands and a run walks to the end, then the second fetch lands
		releaseLink[0]?.("/racing/first");
		await firstFetch;
		const fromFirst = await decideWithPathFacts(walk, facts);
		releaseLink[1]?.("/racing/second");
		await secondFetch;
		const fromSecond = await decideWithPathFacts(walk, facts);

		// Then the run after the second fetch reads its answer, not the walk remembered from the first
		expect([fromFirst, fromSecond]).toEqual(["/racing/first/x", "/racing/second/x"]);
	});

	it("computes a value once per decision, and afresh for the next decision", () => {
		// Given a computation that answers differently on every call
		let calls = 0;
		const compute = (): number => {
			calls += 1;
			return calls;
		};

		// When one decision asks for it twice and the next decision once
		const decision = new PathFacts();
		const answers = [decision.once(compute), decision.once(compute), new PathFacts().once(compute)];

		// Then the first decision keeps its first answer and the next one computes its own
		expect(answers).toEqual([1, 1, 2]);
	});
});
