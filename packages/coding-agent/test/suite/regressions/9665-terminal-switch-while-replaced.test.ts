import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../../../tui/test/virtual-terminal.ts";
import type { ExtensionCommandContext } from "../../../src/core/extensions/types.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { createRuntimeFixture } from "../agent-session-runtime-support.ts";

const cleanups: Array<() => Promise<void> | void> = [];
const createRuntimeForTest = createRuntimeFixture(cleanups);
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// senpi#9665: an extension's switch belongs to the session it was asked from. In the terminal it takes a longer way to
// the runtime than in the other modes, and must not replace the session that a person's /new installed meanwhile.
it.each([
	"its session shuts down",
	"its before-handler runs",
	"the question about the missing folder is open",
] as const)("cancels an extension's switch in the terminal when another session goes live while %s", async (moment) => {
	const cwd = await mkdtemp(join(tmpdir(), "terminal-switch-"));
	const target = join(cwd, "target.jsonl");
	const id = randomUUID();
	const targetCwd = moment === "the question about the missing folder is open" ? join(cwd, "gone") : cwd;
	const header = { type: "session", version: 3, id, cwd: targetCwd, timestamp: new Date(0).toISOString() };
	await writeFile(target, `${JSON.stringify(header)}\n`);
	let kept: ExtensionCommandContext | undefined;
	let own: Promise<{ cancelled: boolean }> | undefined;
	const { runtime } = await createRuntimeForTest(
		(pi) => {
			pi.registerCommand("keep", {
				handler: async (_args, ctx) => {
					kept ??= ctx;
				},
			});
			pi.on("session_shutdown", async () => {
				if (moment !== "its session shuts down" || own) return;
				own = kept?.switchSession(target);
				await own;
			});
			pi.on("session_before_switch", async (event) => {
				if (moment === "its before-handler runs" && event.reason === "resume") await runtime.newSession();
			});
		},
		{ cwd },
	);
	initTheme("dark");
	const mode = new InteractiveMode(runtime, { terminal: new VirtualTerminal(120, 30), initialThemeSetting: "dark" });
	cleanups.push(() => mode.stop());
	await mode.init();
	vi.spyOn(
		InteractiveMode.prototype as unknown as { promptForMissingSessionCwd: () => Promise<string> },
		"promptForMissingSessionCwd",
	).mockImplementation(async () => {
		await runtime.newSession();
		return cwd;
	});
	const first = runtime.session.sessionId;
	await runtime.session.prompt("/keep");

	if (moment === "its session shuts down") await runtime.newSession();
	else own = kept?.switchSession(target);

	expect(await own).toEqual({ cancelled: true });
	expect([first, id]).not.toContain(runtime.session.sessionId);
});
