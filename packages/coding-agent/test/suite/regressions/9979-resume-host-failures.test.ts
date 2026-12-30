import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { expect, it } from "vitest";
import { hostAttachSocket } from "../../../src/core/foreign-session-holders.ts";
import {
	endHostSessionOnHost,
	hostAttachCommand,
	probeHostSession,
	waitForHostHoldersGone,
} from "../../../src/modes/interactive/host-session-takeover.ts";
import { END_BUSY, hostSessionHarness, startHostHolder, writeSyntheticSession } from "./9979-resume-host-support.ts";
import { startInteractiveMode } from "./9979-resume-ui-support.ts";

it("offers only Cancel when a host-looking holder's socket cannot be verified", async () => {
	const root = await mkdtemp(join(tmpdir(), "held-resume-dead-socket-"));
	const file = join(root, "target.jsonl");
	const id = await writeSyntheticSession(file, root);
	const holder = await startHostHolder(file, id, join(root, "missing.sock"), "host-1");
	try {
		const mode = await startInteractiveMode(file, root, () => "Cancel");
		try {
			expect(mode.selectors).toHaveLength(1);
			expect(mode.selectors[0]?.options).toEqual(["Cancel"]);
			expect(mode.selectors[0]?.title).toContain("Could not verify the host session");
			expect(mode.sessionId()).not.toBe(id);
		} finally {
			await mode.dispose();
		}
	} finally {
		await holder.dispose();
		await rm(root, { recursive: true, force: true });
	}
});

it("times out probing a socket that accepts and never answers", async () => {
	const root = await mkdtemp(join(tmpdir(), "held-resume-silent-socket-"));
	const file = join(root, "target.jsonl");
	await writeSyntheticSession(file, root);
	const socketPath = join(root, "silent.sock");
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
	});
	server.listen(socketPath);
	await once(server, "listening");
	try {
		const probe = await probeHostSession(socketPath, file, {
			connectDeadlineMs: 60,
			probeDeadlineMs: 60,
		});
		expect(probe.kind).toBe("unavailable");
		if (probe.kind === "unavailable") expect(probe.reason).toContain("did not answer in time");
	} finally {
		for (const socket of sockets) socket.destroy();
		server.close();
		await once(server, "close");
		await rm(root, { recursive: true, force: true });
	}
});

it("waits for the holder record, releases only the target session, and refuses a stale second release", async () => {
	const harness = await hostSessionHarness();
	try {
		const probe = await probeHostSession(harness.qa.socketPath, harness.targetFile);
		expect(probe.kind).toBe("verified");
		if (probe.kind !== "verified") return;
		expect(probe.attachCommand).toBe(hostAttachCommand(harness.qa.socketPath, harness.durableId));
		const held = await waitForHostHoldersGone(harness.targetFile, {
			holderGoneDeadlineMs: 20,
			holderPollMs: 1,
		});
		expect(held.gone).toBe(false);
		expect(held.remaining).toContain(`pid ${harness.host.pid}`);
		const released = await endHostSessionOnHost(probe.target);
		expect(released).toEqual({ kind: "released", droppedUserMessages: [] });
		const gone = await waitForHostHoldersGone(harness.targetFile, {
			holderGoneDeadlineMs: 1_000,
			holderPollMs: 1,
		});
		expect(gone.gone).toBe(true);
		const listed = await harness.desktop.peer.request({ id: "list", type: "list_sessions" });
		const rows = (listed.data as { sessions: Array<{ sessionId: string }> }).sessions;
		expect(rows.map((row) => row.sessionId)).not.toContain(harness.targetId);
		expect(rows.map((row) => row.sessionId)).toContain(harness.otherId);
		const again = await endHostSessionOnHost(probe.target);
		expect(again.kind).toBe("failed");
		expect(harness.host.exitCode).toBeNull();
	} finally {
		await harness.cleanup();
	}
});

it("hostAttachSocket refuses an unproven, socketless or mixed holder set", () => {
	const host = { pid: 4242, cwd: "/w", host_instance: "h-1", host_socket: "/run/rpc.sock" };
	expect(hostAttachSocket([host])).toBe("/run/rpc.sock");
	expect(hostAttachSocket([{ ...host, host_socket: undefined }])).toBeUndefined();
	expect(hostAttachSocket([{ ...host, unproven: true as const }])).toBeUndefined();
	expect(hostAttachSocket([host, { pid: 7, cwd: "/w" }])).toBeUndefined();
});

it("shows the handed-back queued text when an extension cancels the switch after the host release", async () => {
	const harness = await hostSessionHarness({ holdBusy: true });
	const root = await mkdtemp(join(tmpdir(), "held-resume-cancelled-switch-"));
	try {
		const mode = await startInteractiveMode(
			harness.targetFile,
			root,
			(_title, options) => options.find((option) => option.startsWith("End it there")),
			(_title, options) => {
				expect(options).toContain(END_BUSY);
			},
			{ cancelSwitch: true },
		);
		try {
			expect(mode.sessionId()).not.toBe(harness.durableId);
			await mode.waitForOutput('The host handed back queued messages: "QUEUED TEXT"');
			const listed = await harness.desktop.peer.request({ id: "list", type: "list_sessions" });
			const rows = (listed.data as { sessions: Array<{ sessionId: string }> }).sessions;
			expect(rows.map((row) => row.sessionId)).not.toContain(harness.targetId);
			expect(rows.map((row) => row.sessionId)).toContain(harness.otherId);
		} finally {
			await mode.dispose();
		}
	} finally {
		await rm(root, { recursive: true, force: true });
		await harness.cleanup();
	}
});

it("shows the queued text a host hands back when it refuses to end the session", async () => {
	const root = await mkdtemp(join(tmpdir(), "held-resume-refused-release-"));
	const file = join(root, "target.jsonl");
	const id = await writeSyntheticSession(file, root);
	const socketPath = join(root, "h.sock");
	// The host has stopped the turn and emptied the queue, but the turn didn't end in time.
	const answers: Record<string, object> = {
		list_sessions: { data: { sessions: [{ sessionId: "handle-1", status: "open", durableSessionId: id }] } },
		get_state: { data: { sessionId: id, sessionFile: file, isStreaming: true } },
		attach_session: { data: { sessionId: "handle-1" } },
		release_session: {
			success: false,
			error: "turn_active",
			errorCode: "turn_active",
			errorData: { busy: ["turn"], dropped: { user_messages: ["QUEUED TEXT"] } },
		},
	};
	const sockets = new Set<Socket>();
	const server = createServer((socket) => {
		sockets.add(socket);
		let text = "";
		socket.on("data", (chunk) => {
			const lines = (text + chunk).split("\n");
			text = lines.pop() ?? "";
			for (const line of lines) {
				const command = JSON.parse(line) as { id: string; type: string };
				const answer = { type: "response", id: command.id, command: command.type, success: true };
				socket.write(`${JSON.stringify({ ...answer, ...answers[command.type] })}\n`);
			}
		});
	});
	server.listen(socketPath);
	await once(server, "listening");
	const holder = await startHostHolder(file, id, socketPath, "host-1");
	try {
		const mode = await startInteractiveMode(file, root, (_title, options) => options.find((o) => o === END_BUSY));
		try {
			await mode.waitForOutput("Not resumed: could not end the session on the host (the session is busy)");
			await mode.waitForOutput('The host handed back queued messages: "QUEUED TEXT". They have not been sent.');
			expect(mode.sessionId()).not.toBe(id);
			expect(mode.editorText()).toBe("");
		} finally {
			await mode.dispose();
		}
	} finally {
		await holder.dispose();
		for (const socket of sockets) socket.destroy();
		server.close();
		await once(server, "close");
		await rm(root, { recursive: true, force: true });
	}
});

it("hostAttachCommand quotes a socket path that needs quoting", () => {
	expect(hostAttachCommand("/tmp/a b/rpc.sock", "id-1")).toBe("senpi --attach '/tmp/a b/rpc.sock' --session id-1");
});
