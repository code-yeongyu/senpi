#!/usr/bin/env node
/**
 * A protocol-answering stand-in for the RPC socket host, used by the ensure/handoff suites.
 *
 * It is spawned DETACHED (by `ensureHost` itself in most cases), so nothing holds a handle to it
 * and a case that leaves an unusable registration behind - an unguarded pidfile, a failed ensure -
 * has no way to stop it. Two self-terminating bindings keep that from stranding a host: the fixture
 * exits when the socket path it serves disappears (which happens the moment its sandbox directory
 * is removed), and when its parent is gone (a killed test runner reparents it).
 */
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, win32 } from "node:path";

const socketPath = process.argv[2];
const serverVersion = process.argv[3] ?? "fixture-version";
const capabilities = (process.argv[4] ?? "multi_session,extension_events").split(",").filter(Boolean);
const behavior = process.argv[5] ?? "answer";
/** Optional JSON merged into the protocol answer: instanceId, generation, engineOrdinal, launch_profile. */
const identity = process.argv[6] ? JSON.parse(process.argv[6]) : {};
if (!socketPath) throw new Error("socket path required");
await mkdir(dirname(socketPath), { recursive: true });
if (process.platform !== "win32") await rm(socketPath, { force: true });
let secret;
if (process.platform === "win32") {
	const secretPath = `${socketPath}.secret`;
	try {
		secret = await readFile(secretPath);
	} catch {
		secret = randomBytes(32);
		await writeFile(secretPath, secret, { mode: 0o600 });
	}
}
const transportAddress =
	process.platform === "win32"
		? `\\\\.\\pipe\\senpi-rpc-${createHash("sha256").update(Buffer.concat([Buffer.from(win32.normalize(socketPath).toLowerCase(), "utf8"), secret ?? Buffer.alloc(0)])).digest("hex").slice(0, 32)}`
		: socketPath;
/**
 * A Windows pipe host proves its launch before a client of this release sends anything (senpi#7571), so on win32 the
 * fixture publishes a launch key record under its agent dir, as a real host does, and answers the challenge.
 */
const launch = process.platform === "win32" ? { id: randomUUID(), key: randomBytes(32) } : undefined;
if (launch) {
	const agentDir = process.env.SENPI_CODING_AGENT_DIR;
	if (!agentDir) throw new Error("SENPI_CODING_AGENT_DIR required: the agent dir the fixture's key record goes under");
	const keys = join(agentDir, "rpc", "keys");
	await mkdir(keys, { recursive: true });
	const record = { version: 1, launch_id: launch.id, key: launch.key.toString("hex"), pid: process.pid };
	await writeFile(
		join(keys, launch.id),
		JSON.stringify({ ...record, process_start: null, endpoint: socketPath, created_at: new Date().toISOString() }),
	);
}
const challengeAnswer = (clientNonce) => {
	const serverNonce = randomBytes(32).toString("hex");
	const proof = createHmac("sha256", launch.key)
		.update(["senpi-rpc-server", launch.id, clientNonce, serverNonce].join("\n"), "utf8")
		.digest("hex");
	return { launch_id: launch.id, server_nonce: serverNonce, server_proof: proof };
};
if (behavior === "ignore-term") process.on("SIGTERM", () => {});
const answer = (request) => {
	if (request.type === "authenticate")
		return `${JSON.stringify({ id: request.id, type: "response", command: "authenticate", success: true })}\n`;
	const nonce = launch ? request.auth?.client_nonce : undefined;
	return `${JSON.stringify({
		id: request.id,
		type: "response",
		command: "get_protocol_info",
		success: true,
		data: {
			protocolVersion: 1,
			serverVersion,
			capabilities,
			mode: "multi",
			...identity,
			...(nonce ? { auth: challengeAnswer(nonce) } : {}),
		},
	})}\n`;
};
/** `gated`: released by one line on stdin. */
const gate = new Promise((resolve) => {
	if (behavior !== "gated") return;
	process.stdin.once("data", () => resolve());
});
const server = createServer((socket) => {
	// A prober that gave up closes first; its reset is not the fixture's failure.
	socket.on("error", () => {});
	let buffer = "";
	let handshake = Buffer.alloc(0);
	let authenticated = process.platform !== "win32";
	socket.on("data", (chunk) => {
		if (!authenticated) {
			handshake = Buffer.concat([handshake, chunk]);
			if (handshake.length < secret.length) return;
			// A client of an earlier release sends the pipe secret first; any other first frame is the challenge.
			const sentSecret = timingSafeEqual(handshake.subarray(0, secret.length), secret);
			authenticated = true;
			chunk = sentSecret ? handshake.subarray(secret.length) : handshake;
		}
		buffer += chunk.toString("utf8");
		for (;;) {
			const newline = buffer.indexOf("\n");
			if (newline === -1) return;
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (behavior === "silent") continue;
			const request = JSON.parse(line);
			if (behavior === "gated") {
				// Answers only once the test releases it: a slow host whose timing the test drives.
				process.stdout.write("probe\n");
				gate.then(() => {
					if (!socket.destroyed) socket.write(answer(request));
				});
				continue;
			}
			if (behavior === "exit-after-answer" && !(launch && request.auth?.client_nonce)) {
				// Answers once (a challenge counts with its authenticate), then exits as a supervisor ending its own idle
				// shutdown does.
				socket.write(answer(request), () => process.exit(0));
				return;
			}
			socket.write(answer(request));
		}
	});
});
server.listen(transportAddress, () => {
	if (behavior === "gated") process.stdout.write("listening\n");
});
process.on("SIGTERM", () => {
	if (behavior === "ignore-term") return;
	server.close(() => process.exit(0));
});

/** How often the fixture checks that it still has a reason to exist. */
const SELF_TERMINATION_INTERVAL_MS = 500;
const parentPid = process.ppid;
const watchdog = setInterval(() => {
	// The socket entry is this fixture's whole purpose; on win32 the pipe has no filesystem entry,
	// so the sandbox directory that holds its secret is the equivalent evidence.
	const servingPath = process.platform === "win32" ? dirname(socketPath) : socketPath;
	// A subreaper can adopt us instead of init; any reparent means our original parent died.
	const orphaned = process.ppid !== parentPid;
	if (existsSync(servingPath) && !orphaned) return;
	clearInterval(watchdog);
	server.close(() => process.exit(0));
	// A connected client can hold `close` open; the fixture is disposable, so do not wait for it.
	setTimeout(() => process.exit(0), 1_000).unref();
}, SELF_TERMINATION_INTERVAL_MS);
// Never the reason the fixture stays alive.
watchdog.unref();
