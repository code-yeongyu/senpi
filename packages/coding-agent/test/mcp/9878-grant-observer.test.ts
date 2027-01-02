// senpi#9878: a registry watches a grants file for the project-skill servers it connects. Once the last of them has
// left, as when a host's session is replaced, the watch ends, and nothing keeps the registry.
import { join } from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it, vi } from "vitest";
import { ServerConnection } from "../../src/core/extensions/builtin/mcp/connection.ts";
import { addGrant } from "../../src/core/extensions/builtin/mcp/env-grants-store.ts";
import { HostMcpRegistry } from "../../src/core/extensions/builtin/mcp/host-registry.ts";
import { createMcpLogger } from "../../src/core/extensions/builtin/mcp/log.ts";
import type { ProjectMcpAuthority } from "../../src/core/extensions/builtin/mcp/project-skill-policy.ts";
import { serverConfig } from "./fixtures/reconnect.ts";
import { cleanupRoots, makeRoot } from "./fixtures/service-lifecycle.ts";

const cleanups: Array<() => Promise<void>> = [];
const identity = "a".repeat(64);
afterEach(() => cleanupRoots(cleanups));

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
	const registry = await registryAfterItsLastServerLeft();
	setFlagsFromString("--expose-gc");
	await vi.waitFor(
		() => {
			runInNewContext("gc")();
			// A failed assertion keeps what it compared, so only a yes or no goes into it.
			expect(registry.deref() === undefined).toBe(true);
		},
		{ timeout: 4_000 },
	);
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
