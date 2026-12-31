/**
 * A process that runs one session must not switch onto a session another live process runs: both would write its file.
 * Every start asked already; `switch_session` and an extension's `switchSession` didn't (senpi#10053). Real processes.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { endpoint } from "../rpc-host-endpoint.ts";

const SWITCH = [
	"export default function (pi) {",
	'	pi.registerCommand("go", { description: "switch", handler: async (path, ctx) => {',
	"		const answer = await ctx.switchSession(path).then(() => 'switched', (error) => error.name);",
	'		if (ctx.mode === "rpc") ctx.ui.notify("SWITCH=" + answer);',
	'		else console.error("SWITCH=" + answer);',
	"	} });",
	"}",
].join("\n");

let root: string;
let file: string;
const ends: (() => Promise<void>)[] = [];

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "10053-"));
	await mkdir(join(root, "agent"));
	await writeFile(join(root, "switch.mjs"), SWITCH);
	file = join(root, "shared.jsonl");
	const at = new Date(0).toISOString();
	const lines = [
		{ type: "session", version: 3, id: "0197f6e4-4cf9-7f44-a2d8-f8f7f4910053", cwd: root, timestamp: at },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: at,
			message: { role: "user", content: "hi", timestamp: 1 },
		},
	];
	await writeFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
});

afterEach(async () => {
	for (const end of ends.splice(0)) await end();
	await rm(root, { recursive: true, force: true });
});

function senpi(...args: string[]) {
	const only = ["--no-extensions", "--no-skills", "--no-context-files", "--extension", join(root, "switch.mjs")];
	const child = spawn(process.execPath, [resolve("src/cli.ts"), ...only, ...args], {
		cwd: root,
		env: {
			PATH: process.env.PATH ?? "/usr/bin:/bin",
			HOME: root,
			TMPDIR: root,
			SENPI_CODING_AGENT_DIR: join(root, "agent"),
			SENPI_OFFLINE: "1",
		},
		stdio: ["pipe", "pipe", "pipe"],
	});
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk.toString();
	});
	const closed = once(child, "close");
	const end = async () => {
		child.kill("SIGTERM");
		await closed;
	};
	ends.push(end);
	return { child, closed, end, stderr: () => stderr };
}

function rpc(...args: string[]) {
	const senpiRpc = senpi("--mode", "rpc", ...args);
	const client = endpoint(senpiRpc.child.stdout, senpiRpc.child.stdin, senpiRpc.stderr);
	ends.unshift(async () => client.dispose());
	return { ...senpiRpc, client, switchTo: () => client.request({ type: "switch_session", sessionPath: file }) };
}

/** A process that runs the shared session. */
async function running() {
	const one = rpc("--session", file);
	expect(await one.client.request({ type: "get_state" })).toMatchObject({
		success: true,
		data: { sessionFile: file },
	});
	return one;
}

it("refuses switch_session while another process runs the session, changes nothing, and switches once it has ended", async () => {
	const holder = await running();
	const before = await readFile(file, "utf8");
	const other = rpc("--no-session");

	expect(await other.switchTo()).toMatchObject({
		success: false,
		errorCode: "session_held",
		errorData: { holders: [{ pid: holder.child.pid }] },
	});
	expect(await readFile(file, "utf8")).toBe(before);
	expect(await other.client.request({ type: "get_state" })).not.toMatchObject({ data: { sessionFile: file } });

	await holder.end();
	expect(await other.switchTo()).toMatchObject({ success: true, data: { cancelled: false } });
});

it("refuses an extension's switchSession, in RPC and in print mode", async () => {
	await running();
	const other = rpc("--no-session");
	const told = other.client.wait(
		(record) => record.type === "extension_ui_request" && String(record.message).startsWith("SWITCH="),
	);
	await other.client.request({ type: "prompt", message: `/go ${file}` });
	expect((await told).message).toBe("SWITCH=SessionHeldError");

	const print = senpi("--no-session", "-p", `/go ${file}`);
	print.child.stdin.end();
	await print.closed;
	expect(print.stderr()).toContain("SWITCH=SessionHeldError");
});

it("gives the session to one of two processes that switch onto it at the same moment", async () => {
	const both = [rpc("--no-session"), rpc("--no-session")];
	for (const { client } of both) await client.request({ type: "get_state" });
	const answers = await Promise.all(both.map(({ switchTo }) => switchTo()));

	expect(answers.filter((answer) => answer.success)).toHaveLength(1);
	expect(answers.find((answer) => !answer.success)).toMatchObject({ errorCode: "session_held" });
});
