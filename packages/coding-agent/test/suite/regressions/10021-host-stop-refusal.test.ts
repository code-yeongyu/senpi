// senpi#10021: stop must explain what it observed without starting a host to find out.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths, generationPaths } from "../../../src/modes/rpc/host-daemon-paths.ts";
import { hostCliSandbox, onlyJsonLine, runHostCli, sweepHostCliSandboxes } from "../host-cli-support.ts";

afterEach(sweepHostCliSandboxes);

describe.skipIf(process.platform === "win32")("host stop on a Unix socket", () => {
	it("refuses an unreadable generation during --all before signalling anything", async () => {
		const sandbox = await hostCliSandbox("dir");
		const paths = createHostDaemonPaths(sandbox);
		const generation = generationPaths(paths, "blocked");
		await mkdir(generation.pidFile, { recursive: true });
		await writeFile(paths.pointerFile, JSON.stringify({ instance_id: "blocked" }));
		try {
			const result = await runHostCli(sandbox, ["stop", "--all", "--force", "--json"]);
			expect(result.exitCode).toBe(3);
			expect(onlyJsonLine(result)).toMatchObject({
				action: "refuse",
				reason: "unknown_owner",
				probe: "absent",
				registration: "unreadable",
			});
		} finally {
			await rm(generation.pidFile, { recursive: true });
		}
	});

	it("does not claim to have probed the socket when conditional drain lacks a registration", async () => {
		const sandbox = await hostCliSandbox("cond");
		const result = await runHostCli(sandbox, ["stop", "--drain", "--instance", "unknown", "--if-idle", "--json"]);
		expect(result.exitCode).toBe(3);
		expect(onlyJsonLine(result)).toMatchObject({
			action: "refuse",
			reason: "unknown_owner",
			probe: "unknown",
			registration: "missing",
		});
	});

	it.each([
		["plain", []],
		["forced", ["--force"]],
		["drain", ["--drain"]],
	] as const)("does not claim success for an absent endpoint and no record (%s)", async (_, flags) => {
		const sandbox = await hostCliSandbox("abs");
		const result = await runHostCli(sandbox, ["stop", ...flags]);
		expect(result.exitCode).toBe(3);
		expect(onlyJsonLine(result)).toMatchObject({
			action: "refuse",
			reason: "unknown_owner",
			probe: "absent",
			registration: "missing",
			host: null,
			sessions: null,
			inventory: "senpi host status --all",
		});
		expect(result.stderr).toContain("senpi host status --all");
	});

	it.each([
		"unreachable",
		"no_reply",
		"unusable",
		"unusable_all",
		"answered",
		"overloaded",
		"malformed",
		"auth_required",
	] as const)("does not confuse %s with a missing socket or infer ownership from an empty list", async (probe) => {
		const sandbox = await hostCliSandbox("wire");
		const clients = new Set<Socket>();
		let stalled = false;
		const server = createServer((socket) => {
			clients.add(socket);
			socket.once("close", () => clients.delete(socket));
			if (probe === "no_reply") {
				// Hold the protocol connection until the real probe expires. The
				// independent count connection closes without an answer.
				socket.resume();
				if (stalled) socket.end();
				stalled = true;
				return;
			}
			socket.setEncoding("utf8");
			let buffer = "";
			socket.on("data", (chunk) => {
				buffer += chunk;
				for (let end = buffer.indexOf("\n"); end !== -1; end = buffer.indexOf("\n")) {
					const { id, type } = JSON.parse(buffer.slice(0, end));
					buffer = buffer.slice(end + 1);
					if (probe === "malformed") {
						socket.end("{private-value\n");
						return;
					}
					if (probe === "auth_required") {
						socket.end(JSON.stringify({ id, success: false, errorCode: probe }) + "\n");
						return;
					}
					if (probe === "overloaded") {
						socket.end(JSON.stringify({ id, success: false, errorCode: "host_overloaded" }) + "\n");
						return;
					}
					const data =
						type === "list_sessions"
							? { sessions: [] }
							: probe === "answered"
								? { serverVersion: "1", capabilities: [] }
								: { invalid: "private-value" };
					socket.write(`${JSON.stringify({ id, success: true, data })}\n`);
				}
			});
		});
		if (probe === "unreachable") await writeFile(sandbox.socket, "");
		else {
			server.listen(sandbox.socket);
			await once(server, "listening");
		}
		try {
			const result = await runHostCli(
				sandbox,
				["stop", "--json", "--force", ...(probe === "unusable_all" ? ["--all"] : [])],
				{
					SENPI_RPC_KEY_ROOT: sandbox.root + "/private-value",
				},
			);
			expect(result.exitCode).toBe(3);
			const payload = onlyJsonLine(result);
			if (probe === "auth_required") {
				expect(payload).toMatchObject({
					action: "refuse",
					reason: probe,
					probe: "unusable",
					registration: "unknown",
				});
				expect(result.stdout + result.stderr).not.toContain("private-value");
				return;
			}
			expect(payload).toMatchObject({
				action: "refuse",
				reason: "unknown_owner",
				probe:
					probe === "malformed" || probe === "unusable_all"
						? "unusable"
						: probe === "overloaded"
							? "no_reply"
							: probe,
				registration: "missing",
			});
			expect(payload).not.toHaveProperty("pid");
			expect(result.stdout + result.stderr).not.toContain("private-value");
			if (probe === "answered") expect(payload.sessions).toMatchObject({ total: 0 });
			if (probe === "no_reply") expect(payload.sessions).toBeNull();
		} finally {
			for (const socket of clients) socket.destroy();
			if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});

	it.each([
		"unreadable",
		"mismatch",
		"start_missing",
		"start_unreadable",
		"process_gone",
		"identity_changed",
	] as const)("distinguishes %s without signalling the registered process", async (registration) => {
		const sandbox = await hostCliSandbox("reg");
		const paths = createHostDaemonPaths(sandbox);
		const generation = generationPaths(paths, "case");
		await mkdir(generation.dir, { recursive: true });
		await writeFile(paths.pointerFile, JSON.stringify({ instance_id: "case" }));
		const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
			stdio: ["pipe", "ignore", "ignore"],
		});
		const exit = once(child, "exit");
		await once(child, "spawn");
		try {
			if (registration === "process_gone") {
				child.stdin.end();
				await exit;
			}
			const record = {
				pid: child.pid,
				processStartTime: registration === "start_missing" ? null : "Sat Jan 01 00:00:00 2000 UTC",
				socket: registration === "mismatch" ? `${sandbox.socket}.other` : sandbox.socket,
			};
			await writeFile(generation.pidFile, registration === "unreadable" ? "{private-value" : JSON.stringify(record));
			const result = await runHostCli(
				sandbox,
				["stop", "--force", "--json"],
				registration === "start_unreadable" ? { PATH: sandbox.root } : {},
			);
			expect(result.exitCode).toBe(3);
			expect(onlyJsonLine(result)).toMatchObject({
				action: "refuse",
				reason: "unknown_owner",
				probe: "absent",
				registration,
				host: null,
				sessions: null,
			});
			expect(result.stdout + result.stderr).not.toContain("private-value");
			expect(result.stdout + result.stderr).not.toMatch(new RegExp(`\\b${child.pid}\\b`));
			if (registration !== "process_gone") {
				expect(child.exitCode).toBeNull();
				expect(child.signalCode).toBeNull();
			}
		} finally {
			child.stdin.end();
			await exit;
		}
	});
});
