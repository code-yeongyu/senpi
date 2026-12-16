/**
 * Under Bun the entry points only record the HTTP dispatcher configuration, and undici loads when webfetch first needs
 * it (`core/undici.lazy.ts`). That first request must still run on the configured `EnvHttpProxyAgent`, never on undici's
 * default dispatcher. A CONNECT tunnel for a plain-HTTP origin comes from the agent's `proxyTunnel` option, so the proxy
 * seeing one proves the configured options handled the request.
 */
import http from "node:http";
import net from "node:net";
import * as undici from "undici";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { fetchUrl } from "../../src/core/extensions/builtin/webfetch/webfetch/fetcher.ts";
import { configureHttpDispatcher } from "../../src/core/http-dispatcher.ts";

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy"] as const;

async function listen(server: http.Server | net.Server): Promise<number> {
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address();
	if (!address || typeof address === "string") {
		throw new Error("Server did not bind to a TCP port");
	}
	return address.port;
}

describe("webfetch with undici loaded on first use", () => {
	const originalDispatcher = undici.getGlobalDispatcher();
	const originalFetch = globalThis.fetch;
	const savedProxyEnv = new Map<string, string | undefined>();
	const servers: Array<http.Server | net.Server> = [];

	beforeEach(() => {
		for (const key of PROXY_ENV_KEYS) {
			savedProxyEnv.set(key, process.env[key]);
			delete process.env[key];
		}
	});

	afterEach(async () => {
		const dispatcher = undici.getGlobalDispatcher();
		if (dispatcher !== originalDispatcher) {
			await dispatcher.close();
			undici.setGlobalDispatcher(originalDispatcher);
		}
		globalThis.fetch = originalFetch;
		await Promise.all(
			servers.splice(0).map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
		);
		for (const [key, value] of savedProxyEnv) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});

	it("sends the first request through the configured proxy agent", async () => {
		const origin = http.createServer((_request, response) => {
			response.end("origin");
		});
		servers.push(origin);
		const originPort = await listen(origin);

		const proxyRequestLines: string[] = [];
		const proxy = net.createServer((client) => {
			client.once("data", (data) => {
				const [requestLine = ""] = data.toString().split("\r\n");
				proxyRequestLines.push(requestLine);
				if (!requestLine.startsWith("CONNECT ")) {
					client.end("HTTP/1.1 501 Not Implemented\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
					return;
				}
				const upstream = net.connect(originPort, "127.0.0.1", () => {
					client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
					client.pipe(upstream).pipe(client);
				});
				upstream.on("error", () => client.destroy());
				client.on("error", () => upstream.destroy());
			});
		});
		servers.push(proxy);
		const proxyPort = await listen(proxy);
		process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;

		// The Bun entry points' step: the configuration is recorded and undici stays unloaded.
		configureHttpDispatcher();
		expect(undici.getGlobalDispatcher()).toBe(originalDispatcher);

		const result = await fetchUrl({ url: `http://127.0.0.1:${originPort}/page`, format: "text" });

		expect(new TextDecoder().decode(result.body)).toBe("origin");
		expect(proxyRequestLines).toEqual([`CONNECT 127.0.0.1:${originPort} HTTP/1.1`]);
		expect(undici.getGlobalDispatcher()).toBeInstanceOf(undici.EnvHttpProxyAgent);
	});
});
