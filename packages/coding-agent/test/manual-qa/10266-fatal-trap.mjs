// Run with bun test/manual-qa/10266-fatal-trap.mjs /path/to/plugin on a POSIX host.
// The independent plugin bundle is a release input outside this repository.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

assert.ok(process.argv[2], "Pass the plugin directory to exercise its bundled copy of signal-exit");
const home = mkdtempSync(join(tmpdir(), "fatal-trap-"));
const extension = join(home, "probe.mjs");
const result = join(home, "listeners.json");
try {
	writeFileSync(
		extension,
		`import { writeFileSync } from "node:fs";
		export default async function (pi) {
			const plugin = await import(process.env.PROBE_PLUGIN + "/extensions/omo.js");
			await plugin.default(pi);
			await import(process.env.PROBE_PLUGIN + "/runtime/omo-sdk/config.js");
			pi.on("session_start", () => {
				writeFileSync(process.env.PROBE_RESULT, JSON.stringify({
					tty: process.stdin.isTTY && process.stdout.isTTY,
					traps: process.listenerCount("SIGTRAP"),
				}));
				process.exit(0);
			});
		}`,
	);
	const cli = fileURLToPath(new URL("../../src/cli.ts", import.meta.url));
	const child = Bun.spawn([process.execPath, cli, "--no-extensions", "--extension", extension, "--no-session", "--offline"], {
		cwd: home,
		env: {
			PATH: process.env.PATH,
			HOME: home,
			TMPDIR: home,
			TERM: "xterm-256color",
			PI_OFFLINE: "1",
			SENPI_CODING_AGENT_DIR: join(home, "agent"),
			SENPI_CODING_AGENT_SESSION_DIR: join(home, "sessions"),
			PROBE_PLUGIN: resolve(process.argv[2]),
			PROBE_RESULT: result,
		},
		terminal: { cols: 120, rows: 40, data() {} },
	});
	const watchdog = setTimeout(() => child.kill("SIGKILL"), 30000);
	try {
		assert.equal(await child.exited, 0, "interactive session failed to finish the probe");
		assert.deepEqual(JSON.parse(readFileSync(result, "utf8")), { tty: true, traps: 0 });
	} finally {
		clearTimeout(watchdog);
		child.terminal.close();
	}
} finally {
	rmSync(home, { recursive: true, force: true });
}
