import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	ConfigReloadWatchEngine,
	createFsWatchEventSource,
	type WatchEventSource,
	type WatchTarget,
} from "../../src/core/extensions/builtin/config-reload/watch-engine.ts";

// An installer replaces a skill or extension folder as a whole. An inotify watch stays on the old folder, so on Linux
// every later edit went unseen. These cases use the production event source on real directories. They are about inotify:
// a macOS watch follows the path, and Windows does not let a watched folder be renamed.
describe.runIf(process.platform === "linux")("config reload after a watched directory is replaced", () => {
	let root: string;
	let target: string;
	let changed: Set<string>;
	let arrived: (() => void) | undefined;
	let inPlace: (() => void) | undefined;
	let edits = 0;
	const unplaced = new Set<object>();
	const engines: ConfigReloadWatchEngine[] = [];
	const source = createFsWatchEventSource();

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "config-reload-replaced-"));
		target = join(root, "skills");
		mkdirSync(join(target, "one"), { recursive: true });
		writeFileSync(join(target, "one", "SKILL.md"), "first");
		changed = new Set();
	});

	afterEach(async () => {
		await Promise.all(engines.splice(0).map((engine) => engine.close()));
		rmSync(root, { recursive: true, force: true });
	});

	/** Resolves once every watch the engine asked for is in place; until then an edit has nobody to see it. */
	function watchesInPlace(): Promise<void> {
		return new Promise((resolve) => {
			inPlace = () => unplaced.size === 0 && resolve();
			inPlace();
		});
	}

	async function expectEditSeen(path: string, file = path): Promise<void> {
		await watchesInPlace();
		await expectReported(path, () => writeFileSync(file, `edit ${++edits}`));
	}

	async function expectReported(path: string, act: () => void): Promise<void> {
		changed.clear();
		const seen = new Promise<void>((resolve) => {
			arrived = () => changed.has(path) && resolve();
		});
		act();
		await seen;
	}

	/** The production source, asked to say when each watch is in place. */
	const subscribe: WatchEventSource = (path, listener, options) => {
		const watch = {};
		const placed = () => {
			unplaced.delete(watch);
			inPlace?.();
		};
		unplaced.add(watch);
		const unsubscribe = source(
			path,
			(eventType, filename) => {
				listener(eventType, filename);
				if (filename === null) placed();
			},
			{ recursive: false, ...options, catchUp: true },
		);
		return () => {
			placed();
			return unsubscribe();
		};
	};

	function watchTarget(kind: WatchTarget["kind"] = "dir-recursive", options: Partial<WatchTarget> = {}): void {
		engines.push(
			new ConfigReloadWatchEngine({
				targets: [{ id: "skills", kind, path: target, ...options }],
				subscribe,
				debounceMs: 20,
				onRealChange: ({ changedPaths }) => {
					for (const path of changedPaths) changed.add(path);
					arrived?.();
				},
			}),
		);
	}

	const replace = (directory: string, file: string): void => {
		const next = join(root, "next");
		mkdirSync(next);
		writeFileSync(join(next, file), "second");
		renameSync(directory, join(root, "previous"));
		renameSync(next, directory);
		rmSync(join(root, "previous"), { recursive: true });
	};

	it("sees edits in a child folder that was swapped", async () => {
		const skill = join(target, "one", "SKILL.md");
		watchTarget();
		await expectEditSeen(skill);
		await expectReported(skill, () => replace(join(target, "one"), "SKILL.md"));
		await expectEditSeen(skill);
	});

	it("sees edits after the target itself was swapped", async () => {
		writeFileSync(join(target, "a.md"), "first");
		watchTarget();
		await expectEditSeen(join(target, "a.md"));
		await expectReported(join(target, "a.md"), () => replace(target, "a.md"));
		await expectEditSeen(join(target, "a.md"));
	});

	it("waits for a removed target and picks it up when it is back", async () => {
		const settings = join(target, "settings.json");
		writeFileSync(settings, "first");
		watchTarget("dir", { allowList: ["settings.json"] });
		await expectEditSeen(settings);
		await expectReported(settings, () => rmSync(target, { recursive: true }));
		await expectReported(settings, () => {
			mkdirSync(target);
			writeFileSync(settings, "second");
		});
		await expectEditSeen(settings);
	});

	it("waits for a target that is missing when the engine starts, as after the reload its removal causes", async () => {
		rmSync(target, { recursive: true });
		watchTarget();
		await watchesInPlace();
		await expectReported(join(target, "a.md"), () => {
			mkdirSync(target);
			writeFileSync(join(target, "a.md"), "first");
		});
		await expectEditSeen(join(target, "a.md"));
	});

	it.each([
		["outside the target", "dotfiles"],
		["inside the target", join("skills", "profiles")],
	])("sees edits behind a config file link after its folder %s was swapped", async (_where, folder) => {
		const dotfiles = join(root, folder);
		mkdirSync(dotfiles);
		writeFileSync(join(dotfiles, "settings.json"), "first");
		const link = join(target, "settings.json");
		symlinkSync(join(dotfiles, "settings.json"), link);
		watchTarget("dir", { allowList: ["settings.json"], followConfigFileLinks: true });
		await expectEditSeen(link, join(dotfiles, "settings.json"));
		await expectReported(link, () => replace(dotfiles, "settings.json"));
		await expectEditSeen(link, join(dotfiles, "settings.json"));
	});
});
