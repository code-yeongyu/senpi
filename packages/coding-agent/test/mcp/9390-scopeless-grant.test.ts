import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validGrantProof, withGrantAuthorization } from "../../src/core/extensions/builtin/mcp/auth/oauth-grant.ts";
import { McpTokenStore } from "../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import { assertWorkspaceBuildPrerequisite } from "../support/workspace-build-prerequisite.ts";
import { cleanupRoots, makeRoot, setConfig, type TestRoot } from "./fixtures/service-lifecycle.ts";
import { spawnOAuthIdp } from "./fixtures/spawn-idp.ts";

assertWorkspaceBuildPrerequisite(import.meta.url);

const TOOL = "mcp_fx_tool_1";
const cleanup: Array<() => Promise<void>> = [];
afterEach(() => cleanupRoots(cleanup));

function worker(role: "sign-in" | "refresh" | "session", root: TestRoot, serverUrl: string): ChildProcess {
	const child = spawn(
		process.execPath,
		[join(import.meta.dirname, "fixtures/shared-grant-worker.ts"), role, root.agentDir, root.cwd, serverUrl, TOOL],
		{ stdio: ["ignore", "ignore", "inherit", "ipc"] },
	);
	const exited = once(child, "exit");
	cleanup.push(async () => {
		child.kill("SIGKILL");
		await exited;
	});
	return child;
}

/** The next message of `child`, or an error once it exits without one. */
async function message(child: ChildProcess): Promise<unknown> {
	const answered = once(child, "message");
	const exited = once(child, "exit").then(([code]) => {
		throw new Error(`the worker exited with ${code} before it answered`);
	});
	return (await Promise.race([answered, exited]))[0];
}

async function finished(child: ChildProcess): Promise<void> {
	const [code] = await once(child, "exit");
	expect(code).toBe(0);
}

/** A session in a process of its own, on a sign-in whose token responses name no scope. */
async function openSession(slug: string) {
	const idp = await spawnOAuthIdp(["--rotate-refresh", "--omit-scope"]);
	cleanup.push(idp.cleanup);
	const root = makeRoot(slug, cleanup);
	setConfig(root, {
		fx: { type: "http", url: idp.mcpUrl, auth: "oauth", exposure: "direct", oauth: { clientId: "shared-client" } },
	});
	await finished(worker("sign-in", root, idp.mcpUrl));
	const store = new McpTokenStore({ agentDir: root.agentDir, serverName: "fx", serverUrl: idp.mcpUrl });
	expect(store.read()?.scope).toBeUndefined();
	const session = worker("session", root, idp.mcpUrl);
	expect(await message(session)).toMatchObject({
		event: "ready",
		settled: "settled",
		tools: expect.arrayContaining([TOOL]),
	});
	const firstCall = async () => {
		const answer = message(session);
		session.send("call");
		return answer;
	};
	return { idp, root, store, firstCall };
}

describe("a sign-in whose token responses name no scope (senpi#9390)", () => {
	it("keeps the first call of a session working after another process renewed the sign-in", async () => {
		const { idp, root, store, firstCall } = await openSession("9390-renewed");
		const before = store.read()?.accessToken;
		await finished(worker("refresh", root, idp.mcpUrl));
		expect(store.read()?.accessToken).not.toBe(before);

		const answer = await firstCall();

		expect(answer).toMatchObject({
			event: "result",
			result: { content: [{ type: "text", text: "fixture tool_1 value=one mode=alpha" }] },
		});
		expect(answer).not.toHaveProperty("result.isError");
	});

	it("refuses the call as an error after another process signed in anew", async () => {
		const { idp, root, firstCall } = await openSession("9390-new-sign-in");
		await finished(worker("sign-in", root, idp.mcpUrl));

		expect(await firstCall()).toMatchObject({
			event: "result",
			result: { isError: true, details: { error: { kind: "unavailable" } } },
		});
	});

	it("records that a sign-in named no scope, and lets only a renewal of it carry that on", () => {
		const root = makeRoot("9390-proof", cleanup);
		const context = { serverName: "fx", serverUrl: "https://mcp.test/", agentDir: root.agentDir, clientId: "client" };
		const grant = { accessToken: "a", refreshToken: "r", issuer: "https://as.test", resource: "https://mcp.test/" };

		const signedIn = withGrantAuthorization(grant, context, undefined);
		expect(validGrantProof(signedIn, context)?.scope).toBeNull();
		expect(validGrantProof({ ...signedIn, scope: "read" }, context)).toBeUndefined();
		expect(withGrantAuthorization(grant, context, 'bad"scope').authorization?.proof).toBeUndefined();

		const renewed = withGrantAuthorization({ ...grant, accessToken: "b" }, context, undefined, signedIn);
		expect(renewed.authorization?.id).toBe(signedIn.authorization?.id);
		const malformed = withGrantAuthorization({ ...grant, accessToken: "c" }, context, 'bad"scope', signedIn);
		expect(malformed.authorization?.id).not.toBe(signedIn.authorization?.id);
		expect(malformed.authorization?.proof).toBeUndefined();
		const widened = withGrantAuthorization({ ...grant, accessToken: "d", scope: "read" }, context, "read", signedIn);
		expect(widened.authorization?.id).not.toBe(signedIn.authorization?.id);

		const unproven = { ...grant, authorization: { version: 1 as const, id: "0b7e4b52-6c1d-4c1f-9a51-2f1a0c9d7e11" } };
		expect(withGrantAuthorization(grant, context, undefined, unproven).authorization?.proof).toBeUndefined();
	});
});
