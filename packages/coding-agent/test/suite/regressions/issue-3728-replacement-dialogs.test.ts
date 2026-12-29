import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { endpoint } from "../rpc-host-endpoint.ts";
import { startInProcessHost } from "../rpc-worker-host-support.ts";

const extension = `export default function (pi) {
	pi.registerCommand("hold-dialog", { handler: async (method, ctx) => {
		const answer = method === "select"
			? ctx.ui.select("replacement-dialog", ["yes", "no"])
			: ctx.ui.confirm("replacement-dialog", "Continue?");
		void answer.then(value => ctx.ui.notify("dialog-answer:" + value));
	} });
	pi.registerCommand("replace-session", { handler: async (args, ctx) => {
		const [method, target] = JSON.parse(args);
		switch (method) {
			case "newSession": await ctx.newSession(); break;
			case "switchSession": await ctx.switchSession(target); break;
			case "fork": await ctx.fork("aaaaaaaa"); break;
		}
	} });
}`;

const paths = [
	"new_session",
	"switch_session",
	"fork_before",
	"fork_at",
	"clone",
	"import_jsonl",
	"extension_newSession",
	"extension_switchSession",
	"extension_fork",
] as const;

// Only the listener and extension are shared. Each replacement owns its socket and both durable identities.
let listener: Awaited<ReturnType<typeof startInProcessHost>> | undefined;
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
	await listener?.dispose();
});

// #3728: replacing the runtime must not erase live dialogs from the recovery snapshot.
it.each(paths.flatMap((path) => ["select", "confirm"].map((method) => ({ path, method }))))(
	"keeps the live $method dialog in get_state after $path",
	async ({ path, method }) => {
		vi.stubEnv("SENPI_RPC_TEST_BUN", process.execPath);
		const host = (listener ??= await startInProcessHost(extension));
		await using socket = createConnection(host.socketPath);
		await once(socket, "connect", { signal: AbortSignal.timeout(10_000) });
		const client = endpoint(socket, socket, host.stderrText);
		const key = `${path}-${method}`;
		const initial = join(host.scratch, `${key}-initial.jsonl`);
		const target = join(host.scratch, `${key}-target.jsonl`);
		for (const [file, id] of [
			[initial, `${key}-initial`],
			[target, `${key}-target`],
		] as const) {
			await writeFile(
				file,
				`${[
					{ type: "session", version: 3, id, cwd: host.cwd, timestamp: new Date(0).toISOString() },
					{
						type: "message",
						id: "aaaaaaaa",
						parentId: null,
						timestamp: new Date(0).toISOString(),
						message: { role: "user", content: [{ type: "text", text: "fixture" }], timestamp: 0 },
					},
				]
					.map((entry) => JSON.stringify(entry))
					.join("\n")}\n`,
			);
		}
		const opened = await client.request({ type: "open_session", cwd: host.cwd, sessionPath: initial });
		expect(opened.success).toBe(true);
		const sessionId = opened.data?.sessionId;
		const asked = client.wait((record) => record.type === "extension_ui_request" && record.method === method);
		const [, dialog] = await Promise.all([
			client.request({ type: "prompt", sessionId, message: `/hold-dialog ${method}` }),
			asked,
		]);
		const before = await client.request({ type: "get_state", sessionId });
		expect(before.data?.pendingDialogs).toEqual([expect.objectContaining({ id: dialog.id, method })]);

		let command: Record<string, unknown>;
		switch (path) {
			case "new_session":
			case "clone":
				command = { type: path };
				break;
			case "switch_session":
				command = { type: path, sessionPath: target };
				break;
			case "import_jsonl":
				command = { type: path, inputPath: target };
				break;
			case "fork_before":
			case "fork_at":
				command = { type: "fork", entryId: "aaaaaaaa", position: path === "fork_at" ? "at" : "before" };
				break;
			case "extension_newSession":
			case "extension_switchSession":
			case "extension_fork":
				command = { type: "prompt", message: `/replace-session ${JSON.stringify([path.slice(10), target])}` };
				break;
		}
		expect(await client.request({ ...command, sessionId })).toMatchObject({ success: true });
		const after = await client.request({ type: "get_state", sessionId });
		expect(after.success).toBe(true);
		expect(after.data?.sessionId).not.toBe(before.data?.sessionId);
		expect(after.data?.pendingDialogs).toEqual([expect.objectContaining({ id: dialog.id, method })]);

		expect(
			await client.request({
				type: "extension_ui_response",
				sessionId,
				uiRequestId: dialog.id,
				...(method === "select" ? { value: "yes" } : { confirmed: true }),
			}),
		).toMatchObject({ success: true });
		const resolved = await client.request({ type: "get_state", sessionId });
		expect(resolved.data?.pendingDialogs).toEqual([]);
		expect(await client.request({ type: "close_session", sessionId })).toMatchObject({ success: true });
	},
	60_000,
);
