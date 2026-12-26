import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessagePort } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeTempDir } from "../../../../../scripts/vitest-temp.ts";
import { getAgentDir } from "../../../src/config.ts";
import { retireBunChrome } from "../../../src/core/webview/bun-chrome.ts";
import type { NativeWebView, NativeWebViewClass } from "../../../src/core/webview/native-webview.ts";
import { WebViewService } from "../../../src/core/webview/webview-service.ts";

// No system hands out a pid this high, so the listed Chrome is never alive here and nothing real is signalled.
const CHROME_PID = 2 ** 31 - 2;
const CHROME_ROWS = `${process.pid} 1 100 0 bun.exe\t\n${CHROME_PID} ${process.pid} 200 1 chrome.exe\t--remote-debugging-pipe`;
const platform = Object.getOwnPropertyDescriptor(process, "platform");

/** What the kernel is told about the view it asked for. */
function createView(port: MessagePort): Promise<unknown> {
	return new Promise((resolve) => {
		port.once("message", resolve);
		port.postMessage({ kind: "create", id: 1, viewId: "a", options: { backend: "chrome" }, captureConsole: false });
	});
}

/** Counts closeAll(); a retirement of a Chrome that is not alive opens no view. */
function viewClass() {
	const closed: number[] = [];
	class NoView extends EventTarget implements NativeWebView {
		url = "about:blank";
		title = "";
		loading = false;
		onNavigated: ((url: string, title: string) => void) | null = null;
		onNavigationFailed: ((error: Error) => void) | null = null;
		constructor(_options: Readonly<Record<string, unknown>>) {
			super();
			throw new Error("no view is opened");
		}
		navigate(): Promise<void> {
			return Promise.resolve();
		}
		close(): void {}
	}
	const webViewClass: NativeWebViewClass = Object.assign(NoView, { closeAll: () => closed.push(1) });
	return { webViewClass, closed };
}

const sessionLog = () => readFileSync(join(getAgentDir(), "logs", "session.log"), "utf8");

describe.skipIf(process.platform === "win32")("retiring Bun's Chrome when Windows cannot be asked (senpi#9446)", () => {
	let bin: string;
	const script = (name: string, body: string) => {
		writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
		chmodSync(join(bin, name), 0o755);
	};
	beforeEach(() => {
		bin = makeTempDir(join(tmpdir(), "senpi-9446-"));
		writeFileSync(join(bin, "rows"), `${CHROME_ROWS}\n`);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
		vi.stubEnv("SENPI_CODING_AGENT_DIR", join(bin, "agent"));
		Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	});
	afterEach(() => {
		if (platform) Object.defineProperty(process, "platform", platform);
	});

	it("#given a process list that fails #when Chrome is retired #then it is closed and the failure is logged", async () => {
		script("powershell.exe", "echo 'access denied' >&2; exit 5");
		const { webViewClass, closed } = viewClass();

		await retireBunChrome(webViewClass);

		expect(closed).toEqual([1]);
		expect(sessionLog()).toMatch(/"webview_chrome_retire_failed".*powershell\.exe exited with code 5: access denied/);
	});

	it.each([
		["fails", "exit 1", "tasklist.exe exited with code 1"],
		["prints nothing", "exit 0", "tasklist.exe listed no process"],
	])(
		"#given a final check that %s #when Chrome is retired #then its tree does not count as gone",
		async (_name, body, reason) => {
			script("powershell.exe", `cat '${join(bin, "rows")}'`);
			script("tasklist.exe", body);
			const { webViewClass } = viewClass();

			await retireBunChrome(webViewClass);

			expect(sessionLog()).toContain(reason);
		},
	);

	it("#given a view that fails to launch #when retiring its Chrome fails too #then the kernel sees the launch error and the log the other one", async () => {
		script("powershell.exe", "echo 'access denied' >&2; exit 5");
		const { webViewClass } = viewClass();
		const service = new WebViewService(webViewClass);
		const owner = {};
		const { clientId, port } = service.connect(owner);

		const reply = await createView(port);

		expect(reply).toMatchObject({ kind: "reply", id: 1, ok: false });
		expect(JSON.stringify(reply)).toContain("no view is opened");
		expect(JSON.stringify(reply)).not.toContain("powershell");
		expect(sessionLog()).toContain("powershell.exe exited with code 5: access denied");
		await service.release(clientId, owner);
		port.close();
	});

	it("#given a list without the Chrome tree #when Chrome is retired #then nothing is reported", async () => {
		script("powershell.exe", `cat '${join(bin, "rows")}'`);
		script("tasklist.exe", `echo '"bun.exe","${process.pid}","Console","1","1 K"'`);
		const { webViewClass, closed } = viewClass();

		await retireBunChrome(webViewClass);

		expect(closed).toEqual([1]);
		expect(sessionLog).toThrow("ENOENT");
	});
});
