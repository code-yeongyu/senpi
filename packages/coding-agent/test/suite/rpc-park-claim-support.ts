import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import type { CreateAgentSessionRuntimeResult } from "../../src/core/agent-session-runtime.ts";
import { ProjectTrustStore } from "../../src/core/trust-manager.ts";
import type { RpcCommand, RpcResponse } from "../../src/modes/rpc/rpc-types.ts";
import { SessionCommandRouter } from "../../src/modes/rpc/session-command-router.ts";
import { SessionEventWriter } from "../../src/modes/rpc/session-event-writer.ts";
import { createRpcSessionBinding } from "../../src/modes/rpc/session-binding.ts";
import { RpcSessionRegistry } from "../../src/modes/rpc/session-registry.ts";
import { createHarness, type Harness, type HarnessOptions } from "./harness.ts";

/** The production router, binding, writer and registry; only model execution uses the faux provider. */
export async function parkClaimHost(
	hostOptions: { readonly extensionFactories?: HarnessOptions["extensionFactories"] } = {},
) {
	const extensionFactories = hostOptions.extensionFactories;
	const cwd = await mkdtemp(join(tmpdir(), "rpc-park-claim-"));
	const harnesses: Harness[] = [];
	const closed = new Map<string, PromiseWithResolvers<void>>();
	const records: Record<string, unknown>[] = [];
	const sizes: number[] = [];
	const shutdowns = new Map<string, () => void>();
	const exited = Promise.withResolvers<void>();
	let buildGate: PromiseWithResolvers<void> | undefined;
	let builds = 0;
	const buildWaiters = new Set<() => void>();
	const registry = new RpcSessionRegistry({
		agentDir: cwd,
		onSizeChange: (size) => sizes.push(size),
		createRuntime: async (options) => {
			builds++;
			for (const waiter of [...buildWaiters]) waiter();
			await buildGate?.promise;
			await new ProjectTrustStore(options.agentDir).set(options.cwd, true);
			const h = await createHarness({
				cwd: options.cwd,
				sessionManager: options.sessionManager,
				sessionStartEvent: options.sessionStartEvent,
				models: [
					{ id: "first", reasoning: true },
					{ id: "second", reasoning: true },
				],
				...(extensionFactories === undefined ? {} : { extensionFactories }),
			});
			harnesses.push(h);
			const end = Promise.withResolvers<void>();
			closed.set(h.session.sessionId, end);
			const dispose = h.session.dispose.bind(h.session);
			vi.spyOn(h.session, "dispose").mockImplementation(() => {
				dispose();
				end.resolve();
			});
			return {
				session: h.session,
				services: { cwd: options.cwd, agentDir: options.agentDir },
				diagnostics: [],
			} as unknown as CreateAgentSessionRuntimeResult;
		},
	});
	const replies = new Map<string, PromiseWithResolvers<RpcResponse>>();
	const record = (entry: (typeof records)[number]): void => {
		records.push(entry);
		if (entry.type === "response") replies.get(String(entry.id))?.resolve(entry as unknown as RpcResponse);
	};
	const writer = new SessionEventWriter((line) => record(JSON.parse(line)));
	for (const id of ["owner", "observer"])
		writer.registerConnection(id, {
			writeRaw: (line) => record({ ...JSON.parse(line), connection: id }),
			waitForBackpressure: async () => {},
		});
	const router = new SessionCommandRouter(
		registry,
		writer,
		{ cwd, hostContext: { host_instance: "park-host" } },
		async (...args) => {
			shutdowns.set(args[0], args[3]);
			return createRpcSessionBinding(...args);
		},
		{},
		{ handoverParkedDir: cwd, onEmptyExit: () => exited.resolve() },
	);
	let next = 0;
	return {
		cwd,
		registry,
		router,
		writer,
		records,
		sizes,
		shutdownPark: (sessionId: string) => shutdowns.get(sessionId)?.(),
		harnesses,
		exited: exited.promise,
		get builds() {
			return builds;
		},
		waitForBuild(count = 1): Promise<void> {
			if (builds >= count) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const check = (): void => {
					if (builds < count) return;
					buildWaiters.delete(check);
					resolve();
				};
				buildWaiters.add(check);
			});
		},
		holdBuilds() {
			buildGate = Promise.withResolvers<void>();
		},
		releaseBuilds() {
			buildGate?.resolve();
			buildGate = undefined;
		},
		closed: (durableId: string) => closed.get(durableId)?.promise,
		async request(command: RpcCommand, connection = "owner"): Promise<RpcResponse> {
			const id = `request-${++next}`;
			// A prompt is answered once the session accepted it, after `handle` has returned.
			const reply = Promise.withResolvers<RpcResponse>();
			replies.set(id, reply);
			const response = await writer.withConnection(connection, () => router.handle({ ...command, id }));
			await writer.flush();
			return response ?? reply.promise;
		},
		async [Symbol.asyncDispose]() {
			buildGate?.resolve();
			await router.dispose();
			for (const h of harnesses.reverse()) h.cleanup();
			await rm(cwd, { recursive: true, force: true });
		},
	};
}
