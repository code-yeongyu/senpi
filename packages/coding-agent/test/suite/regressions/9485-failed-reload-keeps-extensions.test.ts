import {
	createAssistantMessageEventStream,
	getApiProvider,
	registerApiProvider,
	unregisterApiProviders,
} from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import type { ResourceLoader } from "../../../src/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../utilities.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#9485: a reload shut the extensions down before it loaded the next ones. When loading failed, the same instances
// were started again, but whatever they had disposed at shutdown stayed gone for the rest of the session.
const API_SOURCE = "qa-9485";

function registerApi(api: string): void {
	const stream = () => createAssistantMessageEventStream();
	registerApiProvider({ api, stream, streamSimple: stream }, API_SOURCE);
}

describe("extensions of a session whose reload does not finish (senpi#9485)", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
		unregisterApiProviders(API_SOURCE);
	});

	/** Every generation opens a store when it is built and disposes it at shutdown, as an extension with a worker does. */
	async function openSession(load: () => Promise<void>, extend?: (pi: ExtensionAPI, generation: number) => void) {
		const events: string[] = [];
		const stores: { open: boolean }[] = [];
		const build = () =>
			createTestExtensionsResult([
				(pi: ExtensionAPI) => {
					const store = { open: true };
					stores.push(store);
					const generation = stores.length;
					pi.on("session_start", (event) => {
						events.push(`${generation} start:${event.reason}`);
					});
					pi.on("session_shutdown", (event) => {
						events.push(`${generation} shutdown:${event.reason}`);
						store.open = false;
					});
					extend?.(pi, generation);
				},
			]);
		let current = await build();
		const resourceLoader: ResourceLoader = {
			...createTestResourceLoader(),
			getExtensions: () => current,
			reload: async () => {
				await load();
				current = await build();
			},
		};
		harness = await createHarness({ resourceLoader });
		await harness.session.bindExtensions({ mode: "rpc" });
		events.length = 0;
		return { session: harness.session, events, stores };
	}

	it("leaves the running extensions alone when loading the next ones fails", async () => {
		let failing = true;
		const { session, events, stores } = await openSession(async () => {
			if (failing) throw new Error("load failed (injected)");
		});

		await expect(session.reload()).rejects.toThrow("load failed (injected)");
		expect(events).toEqual([]);
		expect(stores).toEqual([{ open: true }]);

		failing = false;
		await session.reload();
		expect(events).toEqual(["1 shutdown:reload", "2 start:reload"]);
		expect(stores).toEqual([{ open: false }, { open: true }]);
	});

	it("keeps an API provider registered at session_start when loading the next extensions fails", async () => {
		const { session } = await openSession(
			async () => {
				registerApi("qa-9485-next");
				throw new Error("load failed (injected)");
			},
			(pi) => pi.on("session_start", () => registerApi("qa-9485-running")),
		);
		const running = getApiProvider("qa-9485-running");
		expect(running).toBeDefined();

		await expect(session.reload()).rejects.toThrow("load failed (injected)");

		expect(getApiProvider("qa-9485-running")).toBe(running);
		expect(getApiProvider("qa-9485-next")).toBeUndefined();
	});

	it("keeps the API provider the next extensions registered while the running ones remove theirs", async () => {
		const seenAtShutdown: boolean[] = [];
		const { session } = await openSession(
			async () => {},
			(pi, generation) => {
				registerApi(`qa-9485-${generation}`);
				pi.on("session_shutdown", () => {
					seenAtShutdown.push(getApiProvider(`qa-9485-${generation}`) !== undefined);
					unregisterApiProviders(API_SOURCE);
				});
			},
		);

		await session.reload();

		expect(seenAtShutdown).toEqual([true]);
		expect(getApiProvider("qa-9485-1")).toBeUndefined();
		expect(getApiProvider("qa-9485-2")).toBeDefined();
	});

	it("shuts the extensions down once and starts no others when the session closes while they load", async () => {
		const loading = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const { session, events } = await openSession(async () => {
			loading.resolve();
			await finish.promise;
		});

		const reload = session.reload();
		await loading.promise;
		const closed = session.dispose();
		finish.resolve();
		await closed;
		await reload;

		expect(events).toEqual(["1 shutdown:quit"]);
	});
});
