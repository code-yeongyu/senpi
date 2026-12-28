import { afterEach, expect, it } from "vitest";
import { parseHostSessionArgs } from "../../src/cli/host-session-command.ts";
import { runHostSessionRequest } from "../../src/modes/rpc/host-session-runner.ts";
import { onlyJsonLine, runHostCli } from "./host-cli-support.ts";
import { cleanupHostSessionRigs, rig, wireRig } from "./host-session-support.ts";

afterEach(cleanupHostSessionRigs);

const model = { provider: "anthropic", id: "mock-claude-rpc-2" };
const identity = { effectId: "request-1", settingsRevision: "opaque-a" };
const flags = ["--effect-id", identity.effectId, "--settings-revision", identity.settingsRevision];

it("requires both model identity fields and never downgrades a receipt lookup to a write", () => {
	const args = ["model", "rpc-1", "anthropic/mock-claude-rpc-2"];
	expect(parseHostSessionArgs([...args, ...flags, "--receipt-only"])).toMatchObject({
		command: { action: "model", model, ...identity, receiptOnly: true },
	});
	for (const extra of [flags.slice(0, 2), flags.slice(2), ["--receipt-only"], [...flags, "--effect-id", "again"]]) {
		expect(typeof parseHostSessionArgs([...args, ...extra])).toBe("string");
	}
});

it("refuses an unsupported host before sending the selection", async () => {
	const { target } = await wireRig(() => {
		throw new Error("there must be no fallback state read");
	});
	const request = { action: "model", target, ref: "rpc-1", model, ...identity } as const;
	expect(await runHostSessionRequest(request)).toMatchObject({
		exitCode: 3,
		payload: { reason: "update_required" },
	});
});

it("replays across short-lived clients and reads a parked receipt without loading the session", async () => {
	const { target, ref, opened, client, qa } = await rig();
	const request = { action: "model", target, ref, model, ...identity } as const;
	const applied = { ...identity, status: "applied" };
	const first = await runHostCli(qa, ["session", "model", ref, `${model.provider}/${model.id}`, ...flags]);
	expect(first.exitCode).toBe(0);
	expect(onlyJsonLine(first)).toMatchObject({
		requested: model,
		model,
		pendingModelSwitch: null,
		durableSessionId: opened.payload.durableSessionId,
		receipt: applied,
	});
	expect(await runHostSessionRequest(request)).toMatchObject({ payload: { replayed: true, receipt: applied } });
	const conflict = { ...request, settingsRevision: "another" };
	expect(await runHostSessionRequest(conflict)).toMatchObject({
		exitCode: 3,
		payload: { reason: "effect_id_conflict" },
	});
	await runHostSessionRequest({ action: "close", target, ref });
	expect(await client.listSessions()).toEqual([]);
	const lookup = { ...request, ref: String(opened.payload.sessionPath), receiptOnly: true };
	expect(await runHostSessionRequest(lookup)).toMatchObject({ payload: { receipt: applied } });
	expect(await runHostSessionRequest({ ...lookup, settingsRevision: "different" })).toMatchObject({
		exitCode: 3,
		payload: { reason: "effect_id_conflict" },
	});
	expect(await runHostSessionRequest({ ...lookup, effectId: "missing" })).toMatchObject({
		payload: { receipt: { status: "unknown" } },
	});
	expect(await client.listSessions()).toEqual([]);
	await client.openSession({ sessionPath: String(opened.payload.sessionPath) });
	const reopened = await client.listSessions();
	const routed = reopened.find((row) => row.durableSessionId === opened.payload.durableSessionId);
	expect(routed).toBeDefined();
	expect(await runHostSessionRequest({ ...request, ref: String(opened.payload.durableSessionId) })).toMatchObject({
		payload: { replayed: true, receipt: applied },
	});
});
