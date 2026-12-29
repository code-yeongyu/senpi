import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	ConfigReloadWatchEngine,
	createFsWatchEventSource,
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
	const engines: ConfigReloadWatchEngine[] = [];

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

	/** Edits `path` until the edit is reported: the watch is set in a worker, so the first edits may come before it. */
	async function expectEditSeen(path: string, file = path): Promise<void> {
		changed.clear();
		const seen = new Promise<void>((resolve) => {
			arrived = () => changed.has(path) && resolve();
		});
		let edit = 0;
		const write = () => writeFileSync(file, `${file} edit ${edit++}`);
		write();
		const timer = setInterval(write, 1000);
		try {
			await seen;
		} finally {
			clearInterval(timer);
		}
	}

	async function expectReported(path: string, act: () => void): Promise<void> {
		changed.clear();
		const seen = new Promise<void>((resolve) => {
			arrived = () => changed.has(path) && resolve();
		});
		act();
		await seen;
	}

	function watchTarget(kind: WatchTarget["kind"] = "dir-recursive", options: Partial<WatchTarget> = {}): void {
		engines.push(
			new ConfigReloadWatchEngine({
				targets: [{ id: "skills", kind, path: target, ...options }],
				subscribe: createFsWatchEventSource(),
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
