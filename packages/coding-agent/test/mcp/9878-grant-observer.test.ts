// senpi#9878: a registry watches a grants file for the project-skill servers it connects. Once the last of them has
// left, as when a host's session is replaced, the watch ends, and nothing keeps the registry.
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import type { SharedMcpOptions } from "../../src/core/extensions/builtin/mcp/shared-connection.ts";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { addGrant, observe } from "../../src/core/extensions/builtin/mcp/env-grants-store.ts";
import { HostMcpRegistry } from "../../src/core/extensions/builtin/mcp/host-registry.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import type { ProjectMcpAuthority } from "../../src/core/extensions/builtin/mcp/project-skill-policy.ts";
import { serverConfig } from "./fixtures/reconnect.ts";
import { cleanupRoots, makeRoot } from "./fixtures/service-lifecycle.ts";

const cleanups: Array<() => Promise<void>> = [];
const identity = "a".repeat(64);
afterEach(async () => {
	vi.useRealTimers();
	await cleanupRoots(cleanups);
});

/** Whether nothing holds the object any more. */
async function expectCollected(ref: WeakRef<object>): Promise<void> {
	setFlagsFromString("--expose-gc");
	await vi.waitFor(
		() => {
			runInNewContext("gc")();
			// A failed assertion keeps what it compared, so only a yes or no goes into it.
			expect(ref.deref() === undefined).toBe(true);
		},
		{ timeout: 4_000 },
	);
}

function fixture() {
	const root = makeRoot("grant-observer", cleanups);
	const storePath = join(root.agentDir, "mcp-grants.json");
	const projectPolicy: ProjectMcpAuthority = {
		identity,
		storePath,
		policyDigest: "policy",
		provenanceDigest: "provenance",
		initial: { env: {} } as ProjectMcpAuthority["initial"],
		admit: async () => {},
		resolve: async () => projectPolicy.initial,
	};
	const logger = createMcpLogger("fixture", { logDir: root.agentDir });
	return {
		storePath,
		shared: {
			serverName: "fixture",
			config: { ...serverConfig(), idleTimeoutMin: 1 },
			configHash: "shared",
			agentDir: root.agentDir,
			logger,
			projectPolicy,
		},
		connect: () => new ServerConnection({ serverName: "fixture", config: serverConfig(), logger, projectPolicy }),
	};
}

async function registryAfterItsLastServerLeft(): Promise<WeakRef<object>> {
	const { connect } = fixture();
	const registry = new HostMcpRegistry();
	const owners = [{}, {}] as const;
	for (const owner of owners) registry.attach("fixture", owner, connect);
	for (const owner of owners) await registry.detach("fixture", owner);
	return new WeakRef(registry);
}

it("keeps nothing of a registry whose last project server has left", async () => {
	await expectCollected(await registryAfterItsLastServerLeft());
});

async function registryAfterItsSharedServerIdledOut(): Promise<WeakRef<object>> {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const { shared } = fixture();
	const registry = new HostMcpRegistry();
	const owner = {};
	registry.attachShared("fixture", owner, shared as SharedMcpOptions);
	await registry.detach("fixture", owner);
	expect(registry.size()).toBe(1);
	await vi.advanceTimersByTimeAsync(61_000);
	expect(registry.size()).toBe(0);
	vi.useRealTimers();
	return new WeakRef(registry);
}

it("keeps nothing of a registry whose shared project server has idled out", async () => {
	await expectCollected(await registryAfterItsSharedServerIdledOut());
});

it("lets a watch that ended while it started say nothing about the server that came after it", async () => {
	const { connect, storePath } = fixture();
	const registry = new HostMcpRegistry();
	const [leaves, follows] = [{}, {}];
	registry.attach("fixture", leaves, connect);
	const left = registry.detach("fixture", leaves);
	const connection = registry.attach("fixture", follows, connect);
	// Started with a name that is not granted, so each watch that judges it renews it once.
	Object.defineProperty(connection, "startedGrantNames", { value: ["TOKEN"] });
	const renew = vi.spyOn(connection, "bumpGeneration").mockResolvedValue(undefined);
	await left;
	await vi.waitFor(() => expect(renew).toHaveBeenCalled(), { timeout: 4_000 });
	// A watch started after both has done all that they do.
	(await observe(storePath, () => {}))();
	expect(renew).toHaveBeenCalledTimes(1);
	await registry.dispose();
});

it("blames no later server for an older one that could not be renewed", async () => {
	const { connect, storePath } = fixture();
	const registry = new HostMcpRegistry();
	const [leaves, follows] = [{}, {}];
	const old = registry.attach("fixture", leaves, connect);
	const renewing = Promise.withResolvers<void>();
	const renewal = Promise.withResolvers<void>();
	Object.defineProperty(old, "startedGrantNames", { value: ["TOKEN"] });
	vi.spyOn(old, "bumpGeneration").mockImplementation(() => {
		renewing.resolve();
		return renewal.promise;
	});
	await renewing.promise;
	await registry.detach("fixture", leaves);
	const next = registry.attach("fixture", follows, connect);
	const degraded = vi.spyOn(next, "markDegraded");
	renewal.reject(new Error("the old server did not answer"));
	// Everything that follows the rejection has run once the next timer fires.
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(degraded).not.toHaveBeenCalled();

	const renewed = Promise.withResolvers<void>();
	vi.spyOn(next, "bumpGeneration").mockImplementation(async () => renewed.resolve());
	await addGrant(storePath, identity, { project: "p", skill: "s", server: "fixture" }, ["TOKEN"]);
	await renewed.promise;
	await registry.dispose();
});

it("goes on watching for the servers that are left", async () => {
	const { connect, storePath } = fixture();
	const registry = new HostMcpRegistry();
	const [leaves, stays] = [{}, {}];
	registry.attach("fixture", leaves, connect);
	const connection = registry.attach("fixture", stays, connect);
	const renewed = Promise.withResolvers<void>();
	vi.spyOn(connection, "bumpGeneration").mockImplementation(async () => renewed.resolve());
	await registry.detach("fixture", leaves);
	await addGrant(storePath, identity, { project: "p", skill: "s", server: "fixture" }, ["TOKEN"]);
	await renewed.promise;
	await registry.dispose();
});
