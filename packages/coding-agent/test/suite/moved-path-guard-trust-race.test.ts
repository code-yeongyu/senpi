import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCallLookups } from "../../src/core/extensions/builtin/moved-path-guard/lookups.ts";
import { answer } from "../../src/core/extensions/builtin/moved-path-guard/resolve-async.ts";
import { findMovedPath } from "../../src/core/extensions/builtin/moved-path-guard/resolve.ts";
import { currentPathPlatform } from "../../src/core/extensions/builtin/moved-path-guard/path-match.ts";
import { movedPathWalk } from "../../src/core/extensions/builtin/moved-path-guard/walk.ts";
import {
	breadcrumbBody,
	createMovedLayout,
	MOVED_WORKTREE,
	type MovedLayout,
	writeBreadcrumb,
	writeHomeMarker,
} from "./moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#2898 third review L-a: the trust decision and the content come from the same opened file. A
// breadcrumb swapped (for a symlink, or rewritten past the size cap) right after the guard first touches it must never
// redirect paths to the swapped-in home.

const swap = vi.hoisted(() => ({ file: "", run: undefined as (() => void) | undefined }));
const opened = vi.hoisted((): string[] => []);

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const afterFirstTouch =
		<A extends unknown[], R>(fn: (...args: A) => R) =>
		(...args: A): R => {
			const result = fn(...args);
			if (String(args[0]) === swap.file && swap.run) {
				const run = swap.run;
				swap.run = undefined;
				run();
			}
			return result;
		};
	const openSync = afterFirstTouch(actual.openSync);
	return {
		...actual,
		lstatSync: afterFirstTouch(actual.lstatSync),
		openSync: (...args: Parameters<typeof actual.openSync>) => {
			opened.push(String(args[0]));
			return openSync(...args);
		},
	};
});

// Third review L-d: the synchronous open path touches only the session path, its ancestors' breadcrumbs, and a marker
// inside the user's home; a breadcrumb naming a home elsewhere (a network or automount path) costs no I/O there.
describe("moved-path-guard synchronous bound (#2898)", () => {
	const layouts: MovedLayout[] = [];

	afterEach(() => {
		while (layouts.length > 0) layouts.pop()?.cleanup();
	});

	it("never opens a marker outside the user's home", () => {
		const layout = createMovedLayout();
		layouts.push(layout);
		const outside = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "senpi-outside-home-")));
		writeHomeMarker(outside);
		fs.writeFileSync(
			join(layout.oldRoot, "omo-desktop-moved.json"),
			JSON.stringify(breadcrumbBody(outside, [MOVED_WORKTREE])),
		);
		opened.length = 0;

		const moved = findMovedPath(join(layout.oldWorktree, "a.ts"));

		fs.rmSync(outside, { recursive: true, force: true });
		expect(moved).toBeUndefined();
		expect(opened.filter((path) => path.startsWith(outside))).toEqual([]);
	});
});

describe.runIf(process.platform !== "win32")("moved-path-guard trust on the opened file (#2898)", () => {
	const layouts: MovedLayout[] = [];

	afterEach(() => {
		swap.run = undefined;
		while (layouts.length > 0) layouts.pop()?.cleanup();
	});

	function attackerSetup() {
		const layout = createMovedLayout();
		layouts.push(layout);
		const attackerHome = join(layout.home, "attacker-home");
		writeHomeMarker(attackerHome);
		swap.file = join(layout.oldRoot, "omo-desktop-moved.json");
		return { layout, attackerHome, attackerBody: JSON.stringify(breadcrumbBody(attackerHome, [MOVED_WORKTREE])) };
	}

	it("the async probe ignores a breadcrumb read through a link repointed at a trusted folder before the folder check (#2934)", async () => {
		const { layout, attackerHome, attackerBody } = attackerSetup();
		// A trusted folder with the user's genuine breadcrumb, and a shared folder holding a different file.
		const trusted = join(layout.home, "proj");
		writeBreadcrumb(trusted, breadcrumbBody(layout.newRoot, [MOVED_WORKTREE]));
		const shared = join(layout.home, "shared");
		fs.mkdirSync(join(shared, "proj", MOVED_WORKTREE), { recursive: true });
		fs.writeFileSync(join(shared, "proj", "omo-desktop-moved.json"), attackerBody, { mode: 0o600 });
		const evil = join(layout.home, "evil");
		fs.symlinkSync(shared, evil);
		const target = join(evil, "proj", MOVED_WORKTREE, "a.ts");
		fs.writeFileSync(target, "");
		const breadcrumb = join(evil, "proj", "omo-desktop-moved.json");

		// The probe's own step answers, except that canonicalization fails (the walk then uses the path as spelled) and
		// the link is repointed at the home right after the breadcrumb was read through it.
		const walk = movedPathWalk(target, currentPathPlatform());
		let step = walk.next();
		let swapped = false;
		while (!step.done) {
			const current = step.value;
			const reply =
				current.op === "canonical"
					? undefined
					: await answer(current, currentPathPlatform(), createCallLookups().ask);
			if (current.op === "json" && current.file === breadcrumb && !swapped) {
				swapped = true;
				fs.rmSync(evil);
				fs.symlinkSync(layout.home, evil);
			}
			step = walk.next(reply);
		}

		expect(swapped).toBe(true);
		expect(step.value?.movedTo).not.toBe(attackerHome);
	});

	it("never follows a breadcrumb replaced by a symlink after the guard first touched it", () => {
		const { layout, attackerHome, attackerBody } = attackerSetup();
		const planted = join(layout.home, "planted.json");
		fs.writeFileSync(planted, attackerBody);
		swap.run = () => {
			fs.rmSync(swap.file);
			fs.symlinkSync(planted, swap.file);
		};

		const moved = findMovedPath(join(layout.oldWorktree, "a.ts"));

		expect(moved?.movedTo).not.toBe(attackerHome);
	});

	it("never believes a breadcrumb rewritten past the size cap after the guard first touched it", () => {
		const { layout, attackerHome, attackerBody } = attackerSetup();
		swap.run = () => fs.writeFileSync(swap.file, `${attackerBody.slice(0, -1)},"pad":"${"x".repeat(70 * 1024)}"}`);

		const moved = findMovedPath(join(layout.oldWorktree, "a.ts"));

		expect(moved?.movedTo).not.toBe(attackerHome);
	});
});
