import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BACKGROUND_CONTEXT, withAbortSignal } from "../../src/harness/context.ts";
import { NodeExecutionEnv } from "../../src/harness/env/nodejs.ts";

// senpi#9483: an abort listed the processes synchronously and held every session of the process for up to 5 s. The
// stand-in for powershell.exe answers only after this thread has written a file, which it cannot do while it is held.
const platform = Object.getOwnPropertyDescriptor(process, "platform");
let root: string;

function program(path: string, body: string) {
	mkdirSync(dirname(join(root, path)), { recursive: true });
	writeFileSync(join(root, path), `#!/bin/bash\n${body}\n`);
	chmodSync(join(root, path), 0o755);
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "senpi-9483-"));
	vi.stubEnv("SystemRoot", root);
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	program(
		"System32/taskkill.exe",
		`echo "$*" > "${root}/killed"; for id in "$@"; do [ "$id" -gt 1 ] 2>/dev/null && kill -9 "$id"; done; exit 0`,
	);
});
afterEach(() => {
	if (platform) Object.defineProperty(process, "platform", platform);
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

async function abortedCommand() {
	const controller = new AbortController();
	const started = Promise.withResolvers<void>();
	const env = new NodeExecutionEnv({ cwd: root, shellPath: "/bin/bash" });
	const run = env.exec(
		"echo $$ > pid; echo started; exec sleep 60",
		{ onUpdate: () => started.resolve() },
		withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
	);
	await started.promise;
	return { controller, pid: Number(readFileSync(join(root, "pid"), "utf8")), run };
}

it.skipIf(process.platform === "win32")(
	"keeps this thread free while an aborted command's programs are listed",
	async () => {
		program(
			"System32/WindowsPowerShell/v1.0/powershell.exe",
			`for i in $(seq 40); do [ -e "${root}/free" ] && { cat "${root}/rows"; exit 0; }; sleep 0.1; done; exit 1`,
		);
		const { controller, pid, run } = await abortedCommand();
		writeFileSync(join(root, "rows"), `${pid} ${process.pid} 5 bash.exe\n`);
		controller.abort();
		writeFileSync(join(root, "free"), "");
		expect(await run).toMatchObject({ ok: false, error: { code: "aborted" } });
		expect(readFileSync(join(root, "killed"), "utf8").trim()).toBe(`/F /PID ${pid}`);
	},
);

it.skipIf(process.platform === "win32")("ends an aborted command when Windows' own programs cannot start", async () => {
	rmSync(join(root, "System32"), { recursive: true });
	const { controller, run } = await abortedCommand();
	controller.abort();
	expect(await run).toMatchObject({ ok: false, error: { code: "aborted" } });
	expect(existsSync(join(root, "killed"))).toBe(false);
});
