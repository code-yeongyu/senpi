import { join } from "node:path";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { afterEach, describe, expect, it } from "vitest";
import { McpEraMemory, trackLegacyInitialize } from "../../src/core/extensions/builtin/mcp/modern/era-memory.ts";
import { isModernMcpClient } from "../../src/core/extensions/builtin/mcp/modern/request.ts";
import { EraHarness, readRequestLog, startSwitchingEndpoint } from "./fixtures/era-connection.ts";
import { MrtrScript, startMrtrServer } from "./fixtures/mrtr-2026-server.ts";
import { spawnHttpFixture } from "./fixtures/spawn-fixture.ts";

// D-36: the connection owner remembers the detected era across renew() and re-probes only when it stops holding.
const harness = new EraHarness();
afterEach(() => harness.cleanup());

const discoverCount = async (file: string) =>
	(await readRequestLog(file)).filter((line) => line.method === "server/discover").length;

async function modernServer() {
	const script = new MrtrScript([]);
	const discovers: string[] = [];
	script.onRequest = async (request) => {
		if (request.method === "server/discover") discovers.push(request.method);
	};
	const server = await startMrtrServer(script);
	harness.track(server.close);
	return { url: server.url, discovers };
}

describe("remembered MCP era (D-36)", () => {
	it("a renewed legacy HTTP connection skips the probe", async () => {
		const root = await harness.root("http");
		const log = join(root, "requests.jsonl");
		const http = await spawnHttpFixture(["--request-log", log]);
		harness.track(http.cleanup);
		const connection = harness.connection("http", root, { type: "http", url: http.url });

		await connection.connect();
		await connection.renew();

		expect(connection.state).toBe("connected");
		expect(await discoverCount(log)).toBe(1);
	});

	it("a renewed legacy stdio child receives initialize as its first message", async () => {
		const root = await harness.root("stdio");
		const log = join(root, "requests.jsonl");
		const connection = harness.stdio("stdio", root, ["--request-log", log]);

		await connection.connect();
		await connection.renew();

		const methods = (await readRequestLog(log)).map((line) => line.method);
		expect(methods.filter((method) => method === "server/discover")).toHaveLength(1);
		expect(methods.filter((method) => method === "initialize")).toHaveLength(2);
		// The only discover went to the first child; the renewed child's first request is initialize.
		expect(methods.indexOf("server/discover")).toBe(0);
	});

	it("drops the remembered legacy era when the server behind the URL refuses initialize, then probes again", async () => {
		const root = await harness.root("swap");
		const legacy = await spawnHttpFixture([]);
		harness.track(legacy.cleanup);
		const modern = await modernServer();
		const endpoint = await startSwitchingEndpoint({ legacy: legacy.url, modern: modern.url });
		harness.track(endpoint.close);
		const connection = harness.connection("swap", root, { type: "http", url: endpoint.url });
		await connection.connect();

		endpoint.select("modern");
		await expect(connection.renew()).rejects.toThrow();
		expect(modern.discovers).toHaveLength(0);
		const client = await connection.renew();

		expect(modern.discovers).toHaveLength(1);
		expect(isModernMcpClient(client)).toBe(true);
	});

	// senpi#4377: one exit on a slow start marks a server as legacy; a modern one must be able to lose that mark.
	it.each([-32020, -32602, -32601])(
		"drops the remembered legacy era when initialize is refused with %i",
		async (code) => {
			const memory = new McpEraMemory();
			memory.remember({ kind: "legacy" });
			const transport: Transport = {
				start: async () => {},
				close: async () => {},
				send: async (message) => {
					if ("method" in message && "id" in message)
						transport.onmessage?.({ jsonrpc: "2.0", id: message.id, error: { code, message: "refused" } });
				},
			};
			trackLegacyInitialize(transport, memory);
			await transport.start();
			await transport.send({ jsonrpc: "2.0", id: 1, method: "tools/list" });
			expect(memory.era).toEqual({ kind: "legacy" });
			await transport.send({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} });
			expect(memory.era).toBeUndefined();
		},
	);

	it("a remembered modern era still sends server/discover on every connect", async () => {
		const root = await harness.root("modern");
		const modern = await modernServer();
		const connection = harness.connection("modern", root, { type: "http", url: modern.url });

		await connection.connect();
		await connection.renew();

		expect(modern.discovers).toHaveLength(2);
	});
});
