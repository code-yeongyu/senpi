import { chmodSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TerminalManager } from "../../src/core/extensions/builtin/terminal/manager.ts";
import { type MonitorEvent, MonitorRegistry } from "../../src/core/extensions/builtin/terminal/monitor-registry.ts";
import { TerminalNotifier } from "../../src/core/extensions/builtin/terminal/notify.ts";
import { createPtyBashTool } from "../../src/core/extensions/builtin/terminal/tools/bash.ts";
import { createBashOutputTool } from "../../src/core/extensions/builtin/terminal/tools/bash-output.ts";
import type {
	TerminalToolContext,
	TerminalToolResult,
} from "../../src/core/extensions/builtin/terminal/tools/context.ts";
import { createKillBashTool } from "../../src/core/extensions/builtin/terminal/tools/kill-bash.ts";
import { createMonitorTool } from "../../src/core/extensions/builtin/terminal/tools/monitor.ts";
import type { ExtensionContext } from "../../src/core/extensions/types.ts";
import { makeTempDir } from "../../../../scripts/vitest-temp.ts";

const COMMAND = "npm run deploy";
const textOf = (result: TerminalToolResult) =>
	result.content.map((part) => (part.type === "text" ? part.text : "")).join("\n");

// A shell that cannot start used to look like a command that printed nothing.
describe.skipIf(process.platform === "win32")("a shell that cannot be started", () => {
	let manager: TerminalManager;
	let shellPath: string;
	let notice: PromiseWithResolvers<string>;
	let summary: PromiseWithResolvers<string>;

	beforeEach(() => {
		vi.stubEnv("SENPI_PTY_FORCE_PIPE", "1");
		// The file exists, so senpi accepts it as a shell, but the program that should run it does not.
		shellPath = join(makeTempDir(join(tmpdir(), "senpi-failed-start-")), "bash");
		writeFileSync(shellPath, "#!/nonexistent/interpreter\n");
		chmodSync(shellPath, 0o755);
		manager = new TerminalManager();
		notice = Promise.withResolvers();
		summary = Promise.withResolvers();
	});
	afterEach(async () => {
		await manager.teardown();
	});

	function context(): TerminalToolContext {
		const notifier = new TerminalNotifier({
			sendMessage: (message) => notice.resolve(String(message.content)),
			getContext: () => ({ mode: "tui", model: { id: "fixture" } }) as unknown as ExtensionContext,
			getMode: () => "wake",
			loopRemote: () => false,
		});
		const monitorRegistry = new MonitorRegistry((event: MonitorEvent) => {
			if (event.type === "summary") summary.resolve(event.summary);
		});
		return {
			manager,
			monitorRegistry,
			cwd: tmpdir(),
			shellPath,
			defaultCols: 80,
			defaultRows: 24,
			getEnv: () => ({ ...process.env }),
			onBackgroundExit: (id, view) => notifier.notifyCompletion(id, view),
		};
	}

	function expectFailedStart(text: string): void {
		expect(text).toContain("Failed to spawn");
		expect(text).toContain("ENOENT");
		expect(text).not.toMatch(/completed|finished: exited|status: exited|watcher exited|running in background|Killed/);
	}

	it("is an error of the bash call that names the cause", async () => {
		const result = await createPtyBashTool(context()).execute("bash", { command: COMMAND });

		expect(result.isError).toBe(true);
		expect(result.details).toMatchObject({ status: "start_error" });
		expectFailedStart(textOf(result));
	});

	it("is an error of a background call, and its exit notice and later reads say the same", async () => {
		const ctx = context();
		const started = await createPtyBashTool(ctx).execute("bash", { command: COMMAND, run_in_background: true });
		const bash_id = manager.list()[0]?.id ?? "";

		expect(started.isError).toBe(true);
		expectFailedStart(textOf(started));
		expectFailedStart(await notice.promise);
		expectFailedStart(textOf(await createBashOutputTool(ctx).execute("read", { bash_id })));
		expectFailedStart(textOf(await createKillBashTool(ctx).execute("kill", { bash_id })));
	});

	it("is named in the summary of a monitor", async () => {
		await createMonitorTool(context()).execute("monitor", { description: "ci watch", command: COMMAND });

		expectFailedStart(await summary.promise);
	});
});
