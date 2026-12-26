import { afterEach, describe, expect, it } from "vitest";
import { TerminalManager } from "../../../src/core/extensions/builtin/terminal/manager.ts";
import type { TerminalRuntimeOptions } from "../../../src/core/extensions/builtin/terminal/runtime-session.ts";

const MAX_SESSIONS = 4;
const options: TerminalRuntimeOptions = {
	command: "/bin/sh",
	args: ["-c", "true"],
	cwd: process.cwd(),
	env: process.env,
	cols: 80,
	rows: 24,
};

let manager: TerminalManager;
afterEach(() => manager.close());

// The sessions run a POSIX shell.
describe.skipIf(process.platform === "win32")("terminal sessions started together at the session cap (#9595)", () => {
	it.each([2, MAX_SESSIONS])("starts all %i when every slot holds an exited session", async (count) => {
		manager = new TerminalManager({ maxSessions: MAX_SESSIONS });
		for (let index = 0; index < MAX_SESSIONS; index += 1) {
			const { runtime } = await manager.create("true", options);
			await runtime.session.waitExit();
		}
		expect(manager.activeSize).toBe(0);

		const created = await Promise.all(Array.from({ length: count }, () => manager.create("true", options)));

		expect(new Set(created.map(({ id }) => id)).size).toBe(count);
		expect(manager.size).toBe(MAX_SESSIONS);
	});
});
