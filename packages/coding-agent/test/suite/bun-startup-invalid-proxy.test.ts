/**
 * Under Bun the HTTP dispatcher step leaves undici unloaded unless the environment names a proxy. With a proxy it loads
 * undici at the step, because building the proxy agent is what rejects an invalid proxy URL, and that has to fail at the
 * step with the error the Node path throws, as it did when undici was a static import. Vitest runs on Node, so the Bun
 * path is entered by giving `process.versions` a `bun` entry for the call.
 */
import * as undici from "undici";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { prepareHttpDispatcher } from "../../src/core/undici.lazy.ts";

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy"] as const;

async function onBunPath<T>(run: () => Promise<T>): Promise<T> {
	if (process.versions.bun !== undefined) return run();
	Object.defineProperty(process.versions, "bun", { value: "1.4.5", configurable: true, enumerable: true });
	try {
		return await run();
	} finally {
		Reflect.deleteProperty(process.versions, "bun");
	}
}

async function rejectionOf(step: Promise<void>): Promise<Error> {
	const outcome = await step.then(
		() => undefined,
		(error: unknown) => error,
	);
	if (!(outcome instanceof Error)) {
		throw new Error(`expected the dispatcher step to reject with an Error, got ${String(outcome)}`);
	}
	return outcome;
}

describe("the HTTP dispatcher step on the Bun path", () => {
	const originalDispatcher = undici.getGlobalDispatcher();
	const savedProxyEnv = new Map<string, string | undefined>();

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
		for (const [key, value] of savedProxyEnv) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	});

	it("stays lazy without a proxy and rejects an invalid proxy URL at the step with the Node path's error", async () => {
		await onBunPath(() => prepareHttpDispatcher());
		expect(undici.getGlobalDispatcher()).toBe(originalDispatcher);

		// A missing scheme parses as a URL and then fails undici's own protocol check.
		process.env.HTTP_PROXY = "proxy.invalid:8080";
		const bunPath = await onBunPath(() => rejectionOf(prepareHttpDispatcher()));
		const nodePath = await rejectionOf(prepareHttpDispatcher());

		expect(bunPath).toBeInstanceOf(undici.errors.InvalidArgumentError);
		expect(bunPath.constructor).toBe(nodePath.constructor);
		expect(bunPath.message).toBe(nodePath.message);
	});
});
