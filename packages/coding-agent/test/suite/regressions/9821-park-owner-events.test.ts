// senpi#9821: parked sessions deliver only owner extension events and replies while staying unlisted.
import { fauxAssistantMessage } from "@earendil-works/pi-ai/compat";
import { afterEach, expect, it, vi } from "vitest";
import { EXTENSION_RPC_SUBSCRIBED_CHANNEL } from "../../../src/core/event-bus.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { rpcCommandPayloadError } from "../../../src/modes/rpc/rpc-input-validation.ts";
import { dataOf, statusHost, type RawClient, type WireRecord } from "../rpc-session-status-support.ts";
import { parkClaimHost } from "../rpc-park-claim-support.ts";

interface ParkedProbe {
	readonly answers: Array<{ readonly durableId: string | undefined; readonly data: unknown }>;
	readonly shutdowns: string[];
	shutdownCount: number;
	recordShutdown(durableId: string | undefined): void;
	waitForShutdownCount(count: number): Promise<void>;
}

function newProbe(): ParkedProbe {
	const waiters = new Set<() => void>();
	const probe: ParkedProbe = {
		answers: [],
		shutdowns: [],
		shutdownCount: 0,
		recordShutdown(durableId) {
			probe.shutdownCount++;
			if (durableId !== undefined) probe.shutdowns.push(durableId);
			for (const waiter of [...waiters]) waiter();
		},
		waitForShutdownCount(count) {
			if (probe.shutdownCount >= count) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const check = () => {
					if (probe.shutdownCount < count) return;
					waiters.delete(check);
					resolve();
				};
				waiters.add(check);
			});
		},
	};
	return probe;
}

function parkedRequestExtension(probe: ParkedProbe): (pi: ExtensionAPI) => void {
	return (pi) => {
		let durableId: string | undefined;
		let answered = false;
		const gate = Promise.withResolvers<void>();
		pi.rpc.handle("fixture.toolkit.answer", (data) => {
			probe.answers.push({ durableId, data });
			answered = true;
			gate.resolve();
			return { accepted: true, durableId };
		});
		pi.events.on(EXTENSION_RPC_SUBSCRIBED_CHANNEL, (reply) => {
			if (typeof reply === "function") reply({ name: "omo.toolkit.request", data: { durableId } });
		});
		pi.on("session_start", (_event, ctx) => {
			durableId = ctx.sessionManager.getSessionId();
		});
		pi.on("session_shutdown", () => {
			probe.recordShutdown(durableId);
		});
		pi.on("before_agent_start", async () => {
			if (answered) return;
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 15_000);
				timer.unref?.();
				void gate.promise.then(() => {
					clearTimeout(timer);
					resolve();
				});
			});
		});
	};
}

async function ownerWithEvents(host: Awaited<ReturnType<typeof statusHost>>, name = "owner"): Promise<RawClient> {
	const client = host.client(name);
	await client.request({ type: "set_client_info", capabilities: ["extension_events"] });
	return client;
}

function requestOf(record: WireRecord): { readonly sessionId: string; readonly durableId: string | undefined } {
	const sessionId = record.sessionId;
	if (typeof sessionId !== "string") throw new Error("parked extension event has no sessionId");
	const data = record.data;
	const durableId =
		typeof data === "object" && data !== null && "durableId" in data && typeof data.durableId === "string"
			? data.durableId
			: undefined;
	return { sessionId, durableId };
}

const parkedRequest = (record: WireRecord): boolean =>
	record.type === "extension_event" && record.name === "omo.toolkit.request";

afterEach(() => {
	vi.useRealTimers();
});

it("delivers a parked session's request to its owner, takes its answer, and starts the first turn without waiting", async () => {
	const probe = newProbe();
	await using host = await statusHost({
		deadlineMs: 6_000,
		extensionFactories: [parkedRequestExtension(probe)],
	});
	const owner = await ownerWithEvents(host);
	expect(dataOf(await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true }))).toEqual({
		state: "parked",
	});
	const request = await owner.waitFor(parkedRequest);
	const { sessionId } = requestOf(request);

	expect(probe.answers).toEqual([]);
	const answer = await owner.request({
		type: "extension_request",
		sessionId,
		name: "fixture.toolkit.answer",
		data: { tools: ["read"] },
	});
	expect(answer).toMatchObject({ success: true });
	expect(probe.answers).toEqual([expect.objectContaining({ data: { tools: ["read"] } })]);
	expect(owner.inbox.filter((record) => record.type === "response" && record.id === answer.id)).toHaveLength(1);

	expect(await owner.request({ type: "claim_session", cwd: host.cwd })).toMatchObject({
		success: true,
		data: { sessionId },
	});
	expect(
		await owner.request({
			type: "extension_request",
			sessionId,
			name: "fixture.toolkit.answer",
			data: { afterClaim: true },
		}),
	).toMatchObject({ success: true });
	expect(
		probe.answers.filter(({ data }) => JSON.stringify(data) === JSON.stringify({ tools: ["read"] })),
	).toHaveLength(1);
	expect(owner.inbox.filter((record) => parkedRequest(record) && record.sessionId === sessionId)).toHaveLength(1);
	host.faux.setResponses([fauxAssistantMessage("ready")]);
	const sentAt = Date.now();
	const accepted = await owner.request({ type: "prompt", sessionId, message: "go" });
	expect(accepted).toMatchObject({ success: true });
	const started = await owner.waitFor(
		(record) => record.type === "agent_start" && record.sessionId === sessionId,
		2_000,
	);
	expect(started).toBeTruthy();
	expect(Date.now() - sentAt).toBeLessThan(2_000);
});

it("keeps a parked session's events and answers private to its owner", async () => {
	const probe = newProbe();
	await using host = await statusHost({
		deadlineMs: 6_000,
		extensionFactories: [parkedRequestExtension(probe)],
	});
	const owner = await ownerWithEvents(host);
	const observer = await ownerWithEvents(host, "observer");
	expect(dataOf(await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true }))).toEqual({
		state: "parked",
	});
	const request = await owner.waitFor(parkedRequest);
	const { sessionId } = requestOf(request);
	await host.writer.flush();

	expect(observer.inbox.filter((record) => record.type === "extension_event")).toEqual([]);
	expect(
		await observer.request({
			type: "extension_request",
			sessionId,
			name: "fixture.toolkit.answer",
			data: { from: "observer" },
		}),
	).toMatchObject({ success: false, error: "unknown_session" });
	expect(probe.answers).toEqual([]);
	expect(await observer.request({ type: "claim_session", cwd: host.cwd })).toMatchObject({
		success: true,
		data: { claimed: false },
	});
	expect(await owner.request({ type: "claim_session", cwd: host.cwd })).toMatchObject({
		success: true,
		data: { sessionId },
	});
});

it("ends a parked session when its owner disconnects, and a late answer gets unknown_session", async () => {
	const probe = newProbe();
	await using host = await statusHost({
		deadlineMs: 6_000,
		extensionFactories: [parkedRequestExtension(probe)],
	});
	const owner = await ownerWithEvents(host);
	expect(dataOf(await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true }))).toEqual({
		state: "parked",
	});
	const { sessionId, durableId } = requestOf(await owner.waitFor(parkedRequest));

	const beforeDrop = probe.shutdownCount;
	await host.drop("owner");
	await probe.waitForShutdownCount(beforeDrop + 1);
	if (durableId !== undefined) expect(probe.shutdowns).toContain(durableId);
	const reconnect = host.client("owner");
	const late = await reconnect.request({
		type: "extension_request",
		sessionId,
		name: "fixture.toolkit.answer",
		data: { late: true },
	});
	expect(late).toMatchObject({ success: false, error: "unknown_session" });
	expect(probe.answers).toEqual([]);
	expect(dataOf(await reconnect.request({ type: "list_sessions", include_workers: true })).sessions).toEqual([]);
});

it("expires a parked session after 60 seconds, and a late answer gets unknown_session", async () => {
	const probe = newProbe();
	await using host = await statusHost({
		deadlineMs: 6_000,
		extensionFactories: [parkedRequestExtension(probe)],
	});
	const owner = await ownerWithEvents(host);
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	expect(dataOf(await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true }))).toEqual({
		state: "parked",
	});
	const { sessionId, durableId } = requestOf(await owner.waitFor(parkedRequest));

	const beforeExpiry = probe.shutdownCount;
	await vi.advanceTimersByTimeAsync(60_000);
	vi.useRealTimers();
	await probe.waitForShutdownCount(beforeExpiry + 1);
	await host.writer.flush();
	const late = await owner.request({
		type: "extension_request",
		sessionId,
		name: "fixture.toolkit.answer",
		data: { late: true },
	});
	expect(late).toMatchObject({ success: false, error: "unknown_session" });
	expect(probe.answers).toEqual([]);
	if (durableId !== undefined) expect(probe.shutdowns).toContain(durableId);
	expect(dataOf(await owner.request({ type: "list_sessions", include_workers: true })).sessions).toEqual([]);
});

it("never lists a parked session while it is parked or after it is dropped", async () => {
	const probe = newProbe();
	await using host = await statusHost({
		deadlineMs: 6_000,
		extensionFactories: [parkedRequestExtension(probe)],
	});
	const owner = await ownerWithEvents(host);
	const observer = await ownerWithEvents(host, "observer");
	const subscription = dataOf(await observer.request({ type: "subscribe_sessions", include_workers: true }));
	const subscriptionId = String(subscription.subscriptionId);
	expect(dataOf(await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true }))).toEqual({
		state: "parked",
	});
	const { sessionId } = requestOf(await owner.waitFor(parkedRequest));
	await host.writer.flush();

	for (const client of [owner, observer])
		expect(dataOf(await client.request({ type: "list_sessions", include_workers: true })).sessions).toEqual([]);
	expect(
		observer.inbox.filter(
			(record) =>
				record.sessionId === sessionId &&
				(record.type === "session_status" || record.type === "session_opened" || record.type === "session_closed"),
		),
	).toEqual([]);
	expect(
		observer.inbox.filter(
			(record) =>
				record.type === "session_status" &&
				record.subscriptionId === subscriptionId &&
				record.sessionId === sessionId,
		),
	).toEqual([]);

	await host.drop("owner");
	expect(dataOf(await observer.request({ type: "list_sessions", include_workers: true })).sessions).toEqual([]);
});

it("keeps two connections parking the same profile separate, and one owner's disconnect leaves the other's park", async () => {
	const probe = newProbe();
	await using host = await statusHost({
		deadlineMs: 6_000,
		extensionFactories: [parkedRequestExtension(probe)],
	});
	const owner = await ownerWithEvents(host);
	const observer = await ownerWithEvents(host, "observer");
	const profile = { cwd: host.cwd, kind: "worker", context: { role: "draft" } };
	expect(dataOf(await owner.request({ type: "park_session", ...profile, ownerEvents: true }))).toEqual({
		state: "parked",
	});
	expect(dataOf(await observer.request({ type: "park_session", ...profile, ownerEvents: true }))).toEqual({
		state: "parked",
	});

	const ownerRequest = await owner.waitFor(parkedRequest);
	const observerRequest = await observer.waitFor(
		(record) => parkedRequest(record) && record.sessionId !== ownerRequest.sessionId,
	);
	const ownerId = requestOf(ownerRequest).sessionId;
	const observerId = requestOf(observerRequest).sessionId;
	expect(ownerId).not.toBe(observerId);
	await host.writer.flush();
	expect(owner.inbox.filter((record) => parkedRequest(record) && record.sessionId === observerId)).toEqual([]);
	expect(observer.inbox.filter((record) => parkedRequest(record) && record.sessionId === ownerId)).toEqual([]);

	expect(
		await owner.request({
			type: "extension_request",
			sessionId: ownerId,
			name: "fixture.toolkit.answer",
			data: { owner: true },
		}),
	).toMatchObject({ success: true });
	expect(
		await observer.request({
			type: "extension_request",
			sessionId: observerId,
			name: "fixture.toolkit.answer",
			data: { observer: true },
		}),
	).toMatchObject({ success: true });
	expect(probe.answers.map(({ data }) => data)).toEqual([{ owner: true }, { observer: true }]);

	await host.drop("owner");
	expect(await observer.request({ type: "claim_session", ...profile })).toMatchObject({
		success: true,
		data: { sessionId: observerId },
	});
});

it("delivers the post-claim replacement park's event to the claiming owner and closes it when that owner disconnects", async () => {
	const probe = newProbe();
	await using host = await statusHost({
		deadlineMs: 6_000,
		extensionFactories: [parkedRequestExtension(probe)],
	});
	const owner = await ownerWithEvents(host);
	expect(dataOf(await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true }))).toEqual({
		state: "parked",
	});
	const parked = requestOf(await owner.waitFor(parkedRequest));
	expect(
		await owner.request({
			type: "extension_request",
			sessionId: parked.sessionId,
			name: "fixture.toolkit.answer",
			data: { for: "claim" },
		}),
	).toMatchObject({ success: true });
	expect(await owner.request({ type: "claim_session", cwd: host.cwd })).toMatchObject({
		success: true,
		data: { sessionId: parked.sessionId },
	});

	const replacement = await owner.waitFor((record) => parkedRequest(record) && record.sessionId !== parked.sessionId);
	const replacementId = requestOf(replacement).sessionId;
	const replacementDurableId = requestOf(replacement).durableId;
	expect(replacementId).not.toBe(parked.sessionId);

	const beforeDrop = probe.shutdownCount;
	await host.drop("owner");
	await probe.waitForShutdownCount(beforeDrop + 2);
	if (replacementDurableId !== undefined) expect(probe.shutdowns).toContain(replacementDurableId);
	const reconnect = host.client("owner");
	expect(
		await reconnect.request({
			type: "extension_request",
			sessionId: replacementId,
			name: "fixture.toolkit.answer",
			data: { late: true },
		}),
	).toMatchObject({ success: false, error: "unknown_session" });
	if (parked.durableId !== undefined) expect(probe.shutdowns).toContain(parked.durableId);
});

it("advertises park_owner_events with park_claim and sends nothing to a client that did not declare extension_events", async () => {
	const probe = newProbe();
	await using host = await statusHost({
		deadlineMs: 6_000,
		extensionFactories: [parkedRequestExtension(probe)],
	});
	const owner = host.client("owner");
	const protocol = dataOf(await owner.request({ type: "get_protocol_info" }));
	expect(protocol.capabilities).toEqual(expect.arrayContaining(["park_claim", "park_owner_events"]));
	expect(dataOf(await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true }))).toEqual({
		state: "parked",
	});
	const observer = await ownerWithEvents(host, "observer");
	await host.writer.flush();
	expect(owner.inbox.filter(parkedRequest)).toEqual([]);
	expect(observer.inbox.filter(parkedRequest)).toEqual([]);
	expect(probe.answers).toEqual([]);
});

it("answers an owner's extension_request once while the claim is still in progress", async () => {
	vi.useRealTimers();
	const probe = newProbe();
	await using host = await parkClaimHost({ extensionFactories: [parkedRequestExtension(probe)] });
	expect(
		await host.request({ type: "set_client_info", width: 120, capabilities: ["extension_events"] }),
	).toMatchObject({
		success: true,
	});
	expect(await host.request({ type: "park_session", cwd: host.cwd, ownerEvents: true })).toMatchObject({
		data: { state: "parked" },
	});
	expect(host.records).toContainEqual(
		expect.objectContaining({
			type: "extension_event",
			name: "omo.toolkit.request",
			sessionId: "rpc-1",
			connection: "owner",
		}),
	);
	const entry = host.registry.peek("rpc-1");
	if (entry?.runtime === undefined) throw new Error("park runtime missing");
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const persist = entry.runtime.persistSession.bind(entry.runtime);
	vi.spyOn(entry.runtime, "persistSession").mockImplementation(async () => {
		reached.resolve();
		await release.promise;
		await persist();
	});
	const claiming = host.request({ type: "claim_session", cwd: host.cwd });
	await reached.promise;
	const answer = await host.request({
		type: "extension_request",
		sessionId: "rpc-1",
		name: "fixture.toolkit.answer",
		data: { phase: "during" },
	});
	expect(answer).toMatchObject({ success: true });
	expect(probe.answers).toEqual([expect.objectContaining({ data: { phase: "during" } })]);
	expect(
		host.records.filter(
			(record) => record.type === "response" && record.id === answer.id && record.connection === "owner",
		),
	).toHaveLength(1);
	release.resolve();
	expect(await claiming).toMatchObject({ success: true, data: { sessionId: "rpc-1" } });
});

it("keeps model, thinking, permission, telemetry and open records in the claiming client's order", async () => {
	await using host = await parkClaimHost();
	expect(
		await host.request({ type: "set_client_info", width: 120, capabilities: ["extension_events"] }),
	).toMatchObject({ success: true });
	expect(await host.request({ type: "subscribe_sessions", include_workers: true })).toMatchObject({
		success: true,
	});
	expect(await host.request({ type: "park_session", cwd: host.cwd, ownerEvents: true })).toMatchObject({
		success: true,
		data: { state: "parked" },
	});
	const model = host.harnesses[0].models[1];
	const claimPark = host.registry.claimPark.bind(host.registry);
	vi.spyOn(host.registry, "claimPark").mockImplementation(async (...args) => {
		const claimed = await claimPark(...args);
		const entry = host.registry.peek("rpc-1");
		await host.harnesses[0].session.setSessionModel(model, { source: "rpc" });
		host.harnesses[0].session.setSessionThinkingLevel("high", { source: "rpc" });
		entry?.runtime?.setPermissionPreset("ask");
		return claimed;
	});
	host.records.length = 0;
	expect(
		await host.request({
			type: "claim_session",
			cwd: host.cwd,
			telemetry: { consent: "granted" },
		}),
	).toMatchObject({
		success: true,
		data: {
			sessionId: "rpc-1",
			permissionPreset: "ask",
			state: { model: { id: "second" }, thinkingLevel: "high" },
		},
	});
	await host.writer.flush();
	const owner = host.records
		.filter((record) => record.connection === "owner")
		.map((record) => {
			if (record.type === "session_status") {
				const listed = record.model;
				const id =
					typeof listed === "object" && listed !== null && "id" in listed
						? String((listed as { id: unknown }).id)
						: String(listed);
				return "status:" + id + ":" + String(record.thinkingLevel);
			}
			if (record.type === "response") return "response:" + String(record.command);
			return String(record.type);
		});
	expect(owner).toEqual([
		"status:second:medium",
		"status:second:medium",
		"status:second:high",
		"session_opened",
		"status:second:high",
		"response:claim_session",
	]);
});

it("prepare on connection 1, close it, claim on connection 2", async () => {
	// omo-desktop-app apps/server/src/relayEngine/relayEnginePark.ts: makeRelayEngineParker parks on a
	// connection of its own and releases it; claimOn later claims on the create's connection.
	await using host = await statusHost({ deadlineMs: 6_000 });
	const first = host.client("connection-1");
	const second = host.client("connection-2");
	expect(dataOf(await first.request({ type: "park_session", cwd: host.cwd }))).toEqual({ state: "parked" });
	await host.drop("connection-1");
	const claimed = await second.request({ type: "claim_session", cwd: host.cwd });
	expect(claimed).toMatchObject({ success: true });
	expect(dataOf(claimed)).toMatchObject({ sessionId: expect.any(String) });
});

it("shares an unowned park by folder between connections: already_parked, one build, no events", async () => {
	const probe = newProbe();
	await using host = await parkClaimHost({ extensionFactories: [parkedRequestExtension(probe)] });
	expect(await host.request({ type: "park_session", cwd: host.cwd }, "owner")).toMatchObject({
		success: true,
		data: { state: "parked" },
	});
	expect(await host.request({ type: "park_session", cwd: host.cwd }, "observer")).toMatchObject({
		success: true,
		data: { state: "already_parked" },
	});
	expect(host.builds).toBe(1);
	await host.writer.flush();
	expect(host.records.some((record) => record.type === "extension_event")).toBe(false);
	expect(probe.answers).toEqual([]);
});

it("keeps an owned park and a shared park side by side", async () => {
	await using host = await parkClaimHost();
	expect(await host.request({ type: "park_session", cwd: host.cwd }, "owner")).toMatchObject({
		success: true,
		data: { state: "parked" },
	});
	expect(await host.request({ type: "park_session", cwd: host.cwd, ownerEvents: true }, "owner")).toMatchObject({
		success: true,
		data: { state: "parked" },
	});
	expect(host.builds).toBe(2);
	expect(await host.request({ type: "claim_session", cwd: host.cwd }, "owner")).toMatchObject({
		success: true,
		data: { sessionId: "rpc-2" },
	});
	expect(await host.request({ type: "claim_session", cwd: host.cwd }, "observer")).toMatchObject({
		success: true,
		data: { sessionId: "rpc-1" },
	});
});

it("refuses a non-boolean ownerEvents field in park_session", () => {
	expect(rpcCommandPayloadError({ type: "park_session", cwd: "/work", ownerEvents: "yes" })).toBe(
		"ownerEvents must be a boolean.",
	);
	expect(rpcCommandPayloadError({ type: "park_session", cwd: "/work", ownerEvents: true })).toBeUndefined();
});
