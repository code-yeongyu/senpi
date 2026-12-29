// #9821 and #10023: gate the real registry or binding, not the event loop.
import { expect, it, vi } from "vitest";
import type { RpcSessionEntry } from "../../../src/modes/rpc/session-registry.ts";
import type { RouterContext } from "../../../src/modes/rpc/session-router-context.ts";
import { open } from "../../../src/modes/rpc/session-router-open.ts";
import { parkSession } from "../../../src/modes/rpc/session-router-park.ts";
import { dataOf, statusHost } from "../rpc-session-status-support.ts";

interface Loaded {
	sessionId: string;
	entry: RpcSessionEntry;
}

function holdFirstBinding(context: RouterContext) {
	const reached = Promise.withResolvers<Loaded>();
	const resume = Promise.withResolvers<void>();
	const create = context.createBinding;
	vi.spyOn(context, "createBinding").mockImplementationOnce(async (...args) => {
		const binding = await create(...args);
		reached.resolve({ sessionId: args[0], entry: args[1] });
		await resume.promise;
		return binding;
	});
	return { reached: reached.promise, resume: resume.resolve };
}

function expectRetired(context: RouterContext, { sessionId, entry }: Loaded): void {
	expect(context.registry.peek(sessionId)).toBeUndefined();
	expect(context.bindings.has(sessionId)).toBe(false);
	expect(context.startingBindings.has(sessionId)).toBe(false);
	expect(context.opensByDurableId.size).toBe(0);
	expect(context.opensInFlight).toBe(0);
	expect(entry.parkOwner).toBeUndefined();
	expect(entry.parkOwned).toBeUndefined();
	expect(entry.parkClosed).toBeUndefined();
}

it("gives the speculative binding its owner's capabilities without attaching or announcing it", async () => {
	await using host = await statusHost();
	const owner = host.client("owner");
	await owner.request({ type: "set_client_info", capabilities: ["extension_events"] });
	const context = host.core.router["context"];
	const binding = vi.spyOn(context, "createBinding");
	const result = await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true });
	expect(dataOf(result)).toMatchObject({ state: "parked" });
	const [sessionId, entry, , , options] = binding.mock.calls[0];
	expect(options?.capabilities).toContain("extension_events");
	expect(entry.parkOwned).toBe(true);
	expect(entry.parkOwner).toBe("owner");
	expect(context.sessionsByConnection.get("owner")?.has(sessionId)).not.toBe(true);
	expect(context.registry.list()).toEqual([]);
	expect(context.unannouncedOpens.has(entry)).toBe(true);
	expect(await owner.request({ type: "get_state", sessionId })).toMatchObject({ error: "unknown_session" });
});

it("rolls back a park released during binding before the ledger receives the session", async () => {
	await using host = await statusHost();
	const owner = host.client("owner");
	const context = host.core.router["context"];
	const gate = holdFirstBinding(context);
	const pending = owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true });
	const entry = await gate.reached;
	const binding = context.startingBindings.get(entry.sessionId)?.binding;
	if (!binding) throw new Error("missing starting park binding");
	const dispose = vi.spyOn(binding, "dispose");
	context.parks.releaseOwner("owner");
	gate.resume();
	expect(await pending).toMatchObject({ success: false });
	expect(dispose).toHaveBeenCalledTimes(1);
	expectRetired(context, entry);
	expect(dataOf(await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true }))).toMatchObject({
		state: "parked",
	});
});

it("disposes the starting binding and drops the park owner when binding fails", async () => {
	await using host = await statusHost();
	const owner = host.client("owner");
	const context = host.core.router["context"];
	const create = context.createBinding;
	const loaded = Promise.withResolvers<Loaded>();
	const disposed = Promise.withResolvers<void>();
	vi.spyOn(context, "createBinding").mockImplementationOnce(async (...args) => {
		const binding = await create(...args);
		const dispose = binding.dispose.bind(binding);
		vi.spyOn(binding, "dispose").mockImplementation(async () => {
			await dispose();
			disposed.resolve();
		});
		loaded.resolve({ sessionId: args[0], entry: args[1] });
		throw new Error("park binding failed");
	});
	expect(await owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true })).toMatchObject({
		success: false,
	});
	await disposed.promise;
	expectRetired(context, await loaded.promise);
});

it("rolls back an abort during park load silently and releases the open turn", async () => {
	await using host = await statusHost();
	const observer = host.client("observer");
	await observer.request({ type: "subscribe_sessions" });
	const context = host.core.router["context"];
	const abort = new AbortController();
	const load = context.registry.openSession.bind(context.registry);
	const loaded = Promise.withResolvers<Loaded>();
	vi.spyOn(context.registry, "openSession").mockImplementationOnce(async (...args) => {
		const result = await load(...args);
		const entry = context.registry.peek(result.sessionId);
		if (!entry) throw new Error("load did not create a session");
		loaded.resolve({ sessionId: result.sessionId, entry });
		abort.abort();
		return result;
	});
	const publish = vi.fn();
	const response = await open(context, { type: "open_session", cwd: host.cwd }, undefined, {
		reply: false,
		park: publish,
		parkOwned: true,
		parkOwner: "owner",
		signal: abort.signal,
	});
	expect(response).toMatchObject({ success: false });
	const entry = await loaded.promise;
	expect(publish).not.toHaveBeenCalled();
	expectRetired(context, entry);
	await host.writer.flush();
	expect(observer.inbox.filter((record) => record.sessionId === entry.sessionId)).toEqual([]);
	expect(await observer.request({ type: "open_session", cwd: host.cwd })).toMatchObject({ success: true });
});

it("shares one in-flight park between two requests for the same owner and profile", async () => {
	await using host = await statusHost();
	host.client("owner");
	const context = host.core.router["context"];
	const gate = holdFirstBinding(context);
	const build = vi.spyOn(context.registry, "openSession");
	const park = () =>
		host.writer.withConnection("owner", () =>
			parkSession(context, { type: "park_session", cwd: host.cwd, ownerEvents: true }),
		);
	const first = park();
	await gate.reached;
	const second = park();
	gate.resume();
	const results = await Promise.all([first, second]);
	expect(results).toMatchObject([{ data: { state: "parked" } }, { data: { state: "already_parked" } }]);
	expect(build).toHaveBeenCalledTimes(1);
	expect(context.registry.list()).toEqual([]);
});

it("lets an ordinary open finish while a park for the same profile is still binding", async () => {
	await using host = await statusHost();
	const owner = host.client("owner");
	const ordinary = host.client("ordinary");
	const context = host.core.router["context"];
	const gate = holdFirstBinding(context);
	const parking = owner.request({ type: "park_session", cwd: host.cwd, ownerEvents: true });
	const entry = await gate.reached;
	try {
		const opened = dataOf(await ordinary.request({ type: "open_session", cwd: host.cwd }));
		expect(opened.sessionId).not.toBe(entry.sessionId);
		expect(context.registry.list().map((row) => row.sessionId)).toEqual([opened.sessionId]);
		expect(await ordinary.request({ type: "get_state", sessionId: opened.sessionId })).toMatchObject({
			success: true,
		});
	} finally {
		gate.resume();
	}
	expect(dataOf(await parking)).toMatchObject({ state: "parked" });
	expect(dataOf(await owner.request({ type: "claim_session", cwd: host.cwd }))).toMatchObject({
		sessionId: entry.sessionId,
	});
});
