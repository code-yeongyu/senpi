import { existsSync, renameSync } from "node:fs";
import { afterEach, expect, it } from "vitest";
import { createRuntimeFixture } from "../agent-session-runtime-support.ts";

const cleanups: Array<() => void | Promise<void>> = [];
const createRuntime = createRuntimeFixture(cleanups);

afterEach(async () => {
	while (cleanups.length) await cleanups.pop()?.();
});

// #4670: a command that starts no turn restores the Stop only while its session still owns the file.
it("restores a live hold but never recreates the session file archived by a replacement command", async () => {
	const changes: string[] = [];
	const errors: string[] = [];
	const restored = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	const { runtime } = await createRuntime((pi) => {
		pi.on("session_hold_changed", (event, ctx) => {
			changes.push(event.change);
			// Like the task extension, read the context supplied with each event.
			void ctx.cwd;
			if (changes.length === 3) restored.resolve();
			if (changes.length === 4) released.resolve();
		});
		pi.registerCommand("noop", { description: "Handle input without starting a turn", handler: async () => {} });
		pi.registerCommand("archive", {
			description: "Move the old file after session replacement",
			handler: async (_args, ctx) => {
				const file = ctx.sessionManager.getSessionFile();
				if (!file) throw new Error("Expected a persisted session");
				// The built-in goal handler runs asynchronously before the task observer.
				await released.promise;
				await runtime.newSession({ withSession: async () => renameSync(file, `${file}.archived`) });
			},
		});
	});
	const original = runtime.session;
	original.extensionRunner.onError((error) => errors.push(error.error));
	await original.prompt("seed");
	const file = original.sessionFile;
	if (!file) throw new Error("Expected a persisted session");
	await original.stop();
	await original.prompt("/noop");
	await restored.promise;
	expect(original.paused).toBe(true);
	expect(changes).toEqual(["paused", "resumed", "paused"]);

	await original.prompt("/archive");

	expect(runtime.session).not.toBe(original);
	expect(existsSync(`${file}.archived`)).toBe(true);
	expect({ recreated: existsSync(file), changes, errors }).toEqual({
		recreated: false,
		changes: ["paused", "resumed", "paused", "resumed"],
		errors: [],
	});
});
