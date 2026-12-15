/**
 * senpi#7571: a Windows pipe endpoint proves its launch the way a POSIX socket does, and a client checks that proof
 * before it writes the pipe secret or any command. A pipe name is no proof of who serves it: whoever holds the name
 * once the host is gone receives whatever the next client writes first.
 *
 * Security contract (retained on that ground): the three public-endpoint clients (the RpcClient connector, the host
 * probe, the rpc monitor observer) never send the pipe secret, and refuse a host that does not prove the launch with
 * `host_identity_unproven`; a real pipe host, supervised or bare, publishes its key record in an owner-only directory,
 * answers the challenge, keeps admitting a client from an earlier release that sends the secret, and refuses a client
 * that neither proves the key nor sends the secret. Windows only: named pipes exist nowhere else.
 */
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { openRpcObserver } from "../../../src/core/extensions/builtin/terminal/rpc-monitor-observer.ts";
import { requestOnSocket } from "../../../src/modes/rpc/host-socket-request.ts";
import { RPC_LAUNCH_ID } from "../../../src/modes/rpc/rpc-auth-proof.ts";
import { connectRpcClientSocket } from "../../../src/modes/rpc/rpc-client-socket.ts";
import {
	createSocketSecret,
	readSocketSecret,
	resolveSocketTransportAddress,
	socketSecretPath,
} from "../../../src/modes/rpc/socket-transport.ts";
import { windowsSystemEnvironment } from "../../support/windows-system-env.ts";
import {
	type HostCliSandbox,
	hostCliSandbox,
	onlyJsonLine,
	runHostCli,
	sweepHostCliSandboxes,
} from "../host-cli-support.ts";

type Wire = Record<string, unknown>;
const cliEntry = join(import.meta.dirname, "..", "..", "..", "src", "cli.ts");
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A pipe served by something that is not a proving host: a raw-secret host of an earlier release, or an impostor. */
async function fakePipeHost(kind: "earlier-release" | "impostor") {
	const root = await mkdtemp(join(tmpdir(), "senpi-7571-"));
	const logical = join(root, "r.sock");
	const keyRoot = join(root, "a");
	await mkdir(keyRoot, { recursive: true });
	const secret = await createSocketSecret(socketSecretPath(logical));
	const host = { logical, keyRoot, secret, received: Buffer.alloc(0), frames: [] as Wire[] };
	const server: Server = createServer((connection) => {
		connection.on("error", () => {});
		let admitted = kind === "impostor";
		let pending = Buffer.alloc(0);
		connection.on("data", (chunk: Buffer) => {
			host.received = Buffer.concat([host.received, chunk]);
			pending = Buffer.concat([pending, chunk]);
			if (!admitted) {
				if (pending.length < secret.length) return;
				if (!pending.subarray(0, secret.length).equals(secret)) return void connection.destroy();
				admitted = true;
				pending = pending.subarray(secret.length);
			}
			for (let newline = pending.indexOf(0x0a); newline !== -1; newline = pending.indexOf(0x0a)) {
				const line = pending.subarray(0, newline).toString("utf8");
				pending = pending.subarray(newline + 1);
				let frame: Wire;
				try {
					frame = JSON.parse(line) as Wire;
				} catch {
					continue;
				}
				host.frames.push(frame);
				const data = { protocolVersion: 1, capabilities: [] };
				connection.write(
					`${JSON.stringify({ id: frame.id, type: "response", command: frame.type, success: true, data })}\n`,
				);
			}
		});
	});
	server.listen(resolveSocketTransportAddress(logical, "win32", secret));
	await once(server, "listening");
	cleanups.push(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
	});
	return host;
}

const clients: Record<string, (host: { logical: string; keyRoot: string }) => Promise<unknown>> = {
	"the RpcClient connector": async ({ logical, keyRoot }) =>
		(await connectRpcClientSocket(logical, { keyRoot })).destroy(),
	"a host probe": ({ logical, keyRoot }) =>
		requestOnSocket(logical, { type: "get_protocol_info" }, 5_000, { keyRoot }),
	"the rpc monitor observer": async ({ logical, keyRoot }) => {
		const observer = await openRpcObserver(logical, {}, { record: () => {}, closed: () => {} }, { keyRoot });
		await observer.subscribed.finally(() => observer.close());
	},
};

/** One raw exchange on the pipe: optionally the secret, then one frame; the answer carrying its id, or the close. */
async function pipeExchange(logical: string, frame: Wire, sendSecret: boolean): Promise<Wire | "closed"> {
	const secret = await readSocketSecret(socketSecretPath(logical));
	const socket = createConnection(resolveSocketTransportAddress(logical, "win32", secret));
	socket.on("error", () => {});
	await once(socket, "connect");
	const answer = new Promise<Wire | "closed">((resolve) => {
		let buffered = "";
		socket.on("data", (chunk: Buffer) => {
			buffered += chunk.toString("utf8");
			for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
				const record = JSON.parse(buffered.slice(0, newline)) as Wire;
				buffered = buffered.slice(newline + 1);
				if (record.id === frame.id) resolve(record);
			}
		});
		socket.once("close", () => resolve("closed"));
	});
	if (sendSecret) socket.write(secret);
	socket.write(`${JSON.stringify(frame)}\n`);
	const result = await answer;
	socket.destroy();
	return result;
}

/**
 * The access rules of `dir` as resolved SIDs, whether they are protected from inheritance, and this process's user SID,
 * read through the OS rather than through the code under test. SDDL would print a well-known account by its alias.
 */
async function directoryAcl(
	dir: string,
): Promise<{ readonly user: string; readonly protectedRules: boolean; readonly rules: string[] }> {
	const script = [
		`$acl = Get-Acl -LiteralPath '${dir.replaceAll("'", "''")}'`,
		'$rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | ForEach-Object { "$($_.AccessControlType):$($_.IdentityReference.Value):$($_.IsInherited)" }',
		"\"$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)|$($acl.AreAccessRulesProtected)|$($rules -join ',')\"",
	].join("; ");
	const { stdout } = await promisify(execFile)("powershell.exe", [
		"-NoProfile",
		"-NonInteractive",
		"-Command",
		script,
	]);
	const [user = "", protectedRules = "", rules = ""] = stdout.trim().split("|");
	return { user, protectedRules: protectedRules === "True", rules: rules.split(",").filter(Boolean) };
}

/** The host's proof, its key record in an owner-only directory, and both transition paths of the pipe. */
async function expectProvingPipeHost(agentDir: string, logical: string): Promise<void> {
	const protocol = (await requestOnSocket(logical, { type: "get_protocol_info" }, 10_000, { keyRoot: agentDir })) as
		| Wire
		| undefined;
	const launchId = (protocol?.auth as Wire | undefined)?.launch_id;
	expect(launchId).toMatch(RPC_LAUNCH_ID);
	const keys = join(agentDir, "rpc", "keys");
	expect(existsSync(join(keys, String(launchId)))).toBe(true);

	// Transition: a client of an earlier release still sends the secret first, and is still served.
	expect(await pipeExchange(logical, { id: "legacy", type: "get_protocol_info", observe: true }, true)).toMatchObject({
		id: "legacy",
		success: true,
	});
	// Neither the secret nor a proof: refused before the command runs.
	expect(await pipeExchange(logical, { id: "plain", type: "list_sessions" }, false)).toMatchObject({
		id: "plain",
		success: false,
		errorCode: "auth_required",
	});

	// Protected (no inherited rule) and allowing only this user and SYSTEM: the 0700 of a Windows directory.
	const acl = await directoryAcl(keys);
	expect(acl.protectedRules).toBe(true);
	expect(acl.rules.sort()).toEqual([`Allow:${acl.user}:False`, "Allow:S-1-5-18:False"].sort());
}

describe.runIf(process.platform === "win32")("Windows pipe endpoints prove the host's launch (#7571)", () => {
	for (const [name, connect] of Object.entries(clients)) {
		it(`${name} refuses an impostor that answers without proof, having sent it only the challenge`, async () => {
			const host = await fakePipeHost("impostor");

			await expect(connect(host)).rejects.toMatchObject({ code: "host_identity_unproven" });

			expect(host.received.indexOf(host.secret)).toBe(-1);
			expect(host.frames).toHaveLength(1);
			expect(host.frames[0]).toMatchObject({
				type: "get_protocol_info",
				auth: { client_nonce: expect.stringMatching(/^[0-9a-f]{64}$/) },
			});
		});

		it(`${name} never sends the pipe secret to a host of an earlier release`, async () => {
			const host = await fakePipeHost("earlier-release");

			await connect(host).catch(() => undefined);

			expect(host.received.length).toBeGreaterThan(0);
			expect(host.received.indexOf(host.secret)).toBe(-1);
			expect(host.frames).toEqual([]);
		});
	}

	describe("a supervised pipe host started by host ensure", () => {
		let qa: HostCliSandbox;
		beforeAll(async () => {
			qa = await hostCliSandbox("7571");
			const started = await runHostCli(qa, ["ensure", "--json"]);
			if (started.exitCode !== 0 || onlyJsonLine(started).action !== "start")
				throw new Error(`host ensure did not start a host:\n${started.stdout}${started.stderr}`);
		}, 180_000);
		afterAll(() => sweepHostCliSandboxes(), 120_000);

		it("proves its launch", () => expectProvingPipeHost(qa.agentDir, qa.socket));
	});

	describe("a bare --listen pipe host", () => {
		let root: string;
		let child: ChildProcess;
		beforeAll(async () => {
			root = await mkdtemp(join(tmpdir(), "senpi-7571-bare-"));
			await mkdir(join(root, "a"), { recursive: true });
			child = spawn(process.execPath, [cliEntry, "--mode", "rpc", "--listen", join(root, "r.sock")], {
				cwd: root,
				env: {
					PATH: process.env.PATH ?? "",
					...windowsSystemEnvironment(),
					SENPI_CODING_AGENT_DIR: join(root, "a"),
					SENPI_RUNTIME: "node",
					PI_OFFLINE: "1",
					PI_TELEMETRY: "0",
				},
				stdio: ["ignore", "ignore", "pipe"],
			});
			let stderr = "";
			await new Promise<void>((resolve, reject) => {
				child.stderr?.on("data", (chunk: Buffer) => {
					stderr += chunk.toString("utf8");
					if (stderr.includes("senpi rpc listening on")) resolve();
				});
				child.once("exit", () => reject(new Error(`bare host exited before listening:\n${stderr}`)));
			});
		}, 120_000);
		afterAll(async () => {
			const closed = child.exitCode === null && child.signalCode === null ? once(child, "close") : undefined;
			child.kill();
			await closed;
			await rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
		}, 60_000);

		it("proves its launch", () => expectProvingPipeHost(join(root, "a"), join(root, "r.sock")));
	});
});
