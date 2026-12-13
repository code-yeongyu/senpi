// senpi#8554: the CLI used to open the transcript even for close and unload.
import { rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runHostSessionRequest } from "../../../src/modes/rpc/host-session-runner.ts";
import { RpcClient } from "../../../src/modes/rpc/rpc-client.ts";
import { cleanupHostSessionRigs, rig } from "../host-session-support.ts";

afterEach(cleanupHostSessionRigs);

describe("host session teardown with a lost cwd", () => {
	it("refuses a live handle without a durable id before attaching", async () => {
		const { target, ref, client, cwd } = await rig();
		// A host can list a routing handle before publishing its durable identity.
		vi.spyOn(RpcClient.prototype, "listSessions").mockResolvedValueOnce([{ sessionId: ref, cwd, status: "open" }]);
		const attach = vi.spyOn(RpcClient.prototype, "attachSession");
		expect(await runHostSessionRequest({ action: "close", target, ref })).toMatchObject({
			exitCode: 3,
			payload: { action: "refuse", reason: "session_identity_mismatch", ref },
		});
		expect(attach).not.toHaveBeenCalled();
		expect(await client.listSessions()).toMatchObject([{ sessionId: ref, status: "open", attachments: 0 }]);
	});

	it.each([
		["close", false],
		["close", true],
		["unload", false],
		["unload", true],
	] as const)(
		"host session %s uses the listed dormant handle (cwd replaced by file: %s)",
		async (action, replaced) => {
			const { cwd, ref, target, opened, client } = await rig();
			await runHostSessionRequest({ action: "prompt", target, ref, text: "persist a transcript" });
			expect(
				await runHostSessionRequest({ action: "wait", target, ref, until: "done", timeoutMs: 20_000 }),
			).toMatchObject({ exitCode: 0 });
			const unload = {
				action: "unload",
				target,
				interrupt: false,
				force: false,
				clearQueue: false,
				children: "refuse",
			} as const;
			rmSync(cwd, { recursive: true });
			if (replaced) writeFileSync(cwd, "no longer a directory");
			expect(await runHostSessionRequest({ ...unload, ref })).toMatchObject({ exitCode: 0 });
			expect(await client.listSessions()).toMatchObject([{ dormant: true }]);

			const request =
				action === "close"
					? ({ action, target, ref: String(opened.payload.durableSessionId) } as const)
					: { ...unload, ref: String(opened.payload.sessionPath) };
			const result = await runHostSessionRequest(request);
			expect(result, JSON.stringify(result.payload)).toMatchObject({
				exitCode: 0,
				payload: action === "close" ? { closed: true } : { outcome: "unloaded" },
			});
			// Dial a fresh connection so no local client state can hide a leaked host row.
			expect(await runHostSessionRequest({ action: "list", target })).toMatchObject({
				exitCode: 0,
				payload: { sessions: [] },
			});
			// A transcript alone needs no host work. Repeating teardown must not resurrect it.
			expect(await runHostSessionRequest(request)).toMatchObject({ exitCode: 0 });
			expect(await client.listSessions()).toEqual([]);
		},
	);

	it("closes a running turn after its folder was removed", async () => {
		const { cwd, target, ref, client, fake } = await rig(true);
		expect(await runHostSessionRequest({ action: "prompt", target, ref, text: "stay busy" })).toMatchObject({
			exitCode: 0,
		});
		if ("requested" in fake) await fake.requested;
		expect(await client.listSessions()).toMatchObject([{ activity: "running" }]);
		rmSync(cwd, { recursive: true });
		expect(await runHostSessionRequest({ action: "close", target, ref })).toMatchObject({
			exitCode: 0,
			payload: { closed: true },
		});
		expect(await client.listSessions()).toEqual([]);
	});

	it("closes a live session whose folder became a file", async () => {
		const { cwd, target, ref, client } = await rig();
		rmSync(cwd, { recursive: true });
		writeFileSync(cwd, "replaced");
		const result = await runHostSessionRequest({ action: "close", target, ref });
		expect(result, JSON.stringify(result.payload)).toMatchObject({ exitCode: 0, payload: { closed: true } });
		expect(await client.listSessions()).toEqual([]);
	});
});
