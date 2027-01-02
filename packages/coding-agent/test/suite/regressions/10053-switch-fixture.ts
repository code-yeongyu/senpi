/**
 * Shared fixture for senpi#10053 and senpi#10304: one session file and real `senpi` processes whose extension command
 * switches onto it.
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

const SESSION_ID = "0197f6e4-4cf9-7f44-a2d8-f8f7f4910053";

export async function createSwitchFixture(prefix: string) {
	const root = await mkdtemp(join(tmpdir(), prefix));
	await mkdir(join(root, "agent"));
	await writeFile(join(root, "switch.mjs"), SWITCH);
	const file = join(root, "shared.jsonl");
	const at = new Date(0).toISOString();
	const lines = [
		{ type: "session", version: 3, id: SESSION_ID, cwd: root, timestamp: at },
		{
			type: "message",
			id: "u1",
			parentId: null,
			timestamp: at,
			message: { role: "user", content: "hi", timestamp: 1 },
		},
	];
	await writeFile(file, lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
	const ends: (() => Promise<void>)[] = [];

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
		const state = await one.client.request({ type: "get_state" });
		if (state.success !== true || state.data?.sessionFile !== file)
			throw new Error(`the session did not open: ${JSON.stringify(state)}`);
		return one;
	}

	return {
		root,
		file,
		id: SESSION_ID,
		senpi,
		rpc,
		running,
		async dispose() {
			for (const end of ends.splice(0)) await end();
			await rm(root, { recursive: true, force: true });
		},
	};
}

export type SwitchFixture = Awaited<ReturnType<typeof createSwitchFixture>>;
