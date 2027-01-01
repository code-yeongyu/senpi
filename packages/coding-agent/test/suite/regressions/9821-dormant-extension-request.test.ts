import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { recordHandoverParkedSession } from "../../../src/modes/rpc/host-handover-parked.ts";
import { parkClaimHost } from "../rpc-park-claim-support.ts";

const DURABLE_SESSION_ID = "0197f6e4-4cf9-7f44-a2d8-f8f7f49e8554";

it("keeps the base not-attached answer for an extension_request to a dormant parked session", async () => {
	await using host = await parkClaimHost();
	const sessionPath = join(host.cwd, "lane.jsonl");
	await writeFile(
		sessionPath,
		JSON.stringify({
			type: "session",
			version: 3,
			id: DURABLE_SESSION_ID,
			timestamp: new Date(0).toISOString(),
			cwd: host.cwd,
		}) + "\n",
	);
	await recordHandoverParkedSession(host.cwd, {
		sessionPath,
		cwd: host.cwd,
		durableSessionId: DURABLE_SESSION_ID,
		retainOnDisconnect: true,
	});
	const list = await host.request({ type: "list_sessions", include_workers: true } as never);
	const rows = (list as unknown as { data?: { sessions?: Array<Record<string, unknown>> } }).data?.sessions ?? [];
	const dormant = rows.find((row) => row.dormant === true);
	const sessionId = typeof dormant?.sessionId === "string" ? dormant.sessionId : "";
	expect(sessionId).not.toBe("");
	const response = await host.request({
		type: "extension_request",
		sessionId,
		name: "fixture.none",
		data: {},
	} as never);
	expect(response).toMatchObject({
		success: false,
		error: "session_not_attached",
		errorCode: "session_not_attached",
	});
});

it("keeps the base not-attached answer for an extension_request naming a session nothing knows", async () => {
	await using host = await parkClaimHost();
	const response = await host.request({
		type: "extension_request",
		sessionId: "rpc-999",
		name: "fixture.none",
		data: {},
	} as never);
	expect(response).toMatchObject({
		success: false,
		error: "session_not_attached",
		errorCode: "session_not_attached",
	});
});

afterEach(() => {
	vi.useRealTimers();
});

it("keeps main's not-attached answer for a shared park's late extension_request", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	await using host = await parkClaimHost();
	expect(await host.request({ type: "park_session", cwd: host.cwd })).toMatchObject({
		success: true,
		data: { state: "parked" },
	});
	expect(host.registry.peek("rpc-1")?.speculative).toBe(true);
	await vi.advanceTimersByTimeAsync(60_000);
	await host.writer.flush();
	const response = await host.request({
		type: "extension_request",
		sessionId: "rpc-1",
		name: "fixture.none",
		data: {},
	} as never);
	expect(response).toMatchObject({
		success: false,
		error: "session_not_attached",
		errorCode: "session_not_attached",
	});
});
