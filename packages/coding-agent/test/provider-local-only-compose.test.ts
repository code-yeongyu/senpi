import { createAssistantMessageEventStream, createProvider, type Provider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { withVirtualModels } from "../src/core/virtual-models.ts";
import {
	chatDefinition,
	chatModel,
	createRuntime,
	EXTENSION_HOST,
	type ModelsJsonFile,
	modelsJsonFile,
} from "./support/baseurl-override-fixture.ts";

let models: ModelsJsonFile | undefined;

afterEach(() => {
	models?.remove();
	models = undefined;
});

function dummyStream() {
	const stream = createAssistantMessageEventStream();
	stream.end();
	return stream;
}

function nativeLocalOnlyProvider(id: string, localOnly?: boolean): Provider {
	return createProvider({
		id,
		name: id,
		baseUrl: EXTENSION_HOST,
		...(localOnly !== undefined ? { localOnly } : {}),
		auth: {
			apiKey: {
				name: "Test key",
				resolve: async () => ({ auth: { apiKey: "test" }, source: "test" }),
			},
		},
		models: [chatModel(id, "m1", EXTENSION_HOST)],
		api: {
			stream: () => dummyStream(),
			streamSimple: () => dummyStream(),
		},
	});
}

describe("Provider localOnly preservation (#9783)", () => {
	it("preserves localOnly from registerProvider(name, config) onto composed Provider", async () => {
		models = modelsJsonFile({
			"ext-local": { baseUrl: "https://override.invalid/v1" },
		});
		const runtime = await createRuntime(models.path);
		await runtime.registerProvider("ext-local", {
			baseUrl: EXTENSION_HOST,
			apiKey: "TEST_KEY",
			api: "openai-completions",
			localOnly: true,
			models: [chatDefinition("m1")],
		});

		const provider = runtime.getProvider("ext-local");
		expect(provider?.localOnly).toBe(true);
		expect(provider?.baseUrl).toBe("https://override.invalid/v1");
	});

	it("preserves localOnly on native createProvider() registrations and across models.json overlays", async () => {
		models = modelsJsonFile({
			"native-local": { baseUrl: "https://overlay.invalid/v1" },
		});
		const runtime = await createRuntime(models.path);
		const raw = nativeLocalOnlyProvider("native-local", true);
		expect(raw.localOnly).toBe(true);

		await runtime.registerNativeProvider(raw);
		const composed = runtime.getProvider("native-local");
		expect(composed?.localOnly).toBe(true);
		expect(composed?.baseUrl).toBe("https://overlay.invalid/v1");
	});

	it("preserves localOnly without overlays and allows extension localOnly: false to override base", async () => {
		models = modelsJsonFile({});
		const runtime = await createRuntime(models.path);
		await runtime.registerNativeProvider(nativeLocalOnlyProvider("native-bare", true));
		expect(runtime.getProvider("native-bare")?.localOnly).toBe(true);

		await runtime.registerNativeProvider(nativeLocalOnlyProvider("native-overridden", true));
		await runtime.registerProvider("native-overridden", {
			localOnly: false,
			api: "openai-completions",
			baseUrl: EXTENSION_HOST,
			models: [chatDefinition("m1")],
		});
		expect(runtime.getProvider("native-overridden")?.localOnly).toBe(false);
	});

	it("omits own localOnly property when unset on createProvider and composed Provider", async () => {
		models = modelsJsonFile({
			"ext-plain": { baseUrl: "https://override.invalid/v1" },
		});
		const nativePlain = nativeLocalOnlyProvider("native-plain");
		expect(Object.hasOwn(nativePlain, "localOnly")).toBe(false);

		const runtime = await createRuntime(models.path);
		await runtime.registerNativeProvider(nativePlain);
		const nativePlainProvider = runtime.getProvider("native-plain");
		if (!nativePlainProvider) throw new Error("expected native-plain provider");
		expect(Object.hasOwn(nativePlainProvider, "localOnly")).toBe(false);

		await runtime.registerProvider("ext-plain", {
			baseUrl: EXTENSION_HOST,
			apiKey: "TEST_KEY",
			api: "openai-completions",
			models: [chatDefinition("m1")],
		});
		const extPlainProvider = runtime.getProvider("ext-plain");
		if (!extPlainProvider) throw new Error("expected ext-plain provider");
		expect(Object.hasOwn(extPlainProvider, "localOnly")).toBe(false);
	});

	it("preserves localOnly through withVirtualModels", () => {
		const flagged = nativeLocalOnlyProvider("virt-local", true);
		const wrapped = withVirtualModels("virt-local", flagged, [chatModel("virt-local", "v1", EXTENSION_HOST)]);
		expect(wrapped.localOnly).toBe(true);

		const plain = nativeLocalOnlyProvider("virt-plain");
		const wrappedPlain = withVirtualModels("virt-plain", plain, [chatModel("virt-plain", "v1", EXTENSION_HOST)]);
		expect(Object.hasOwn(wrappedPlain, "localOnly")).toBe(false);
	});
});
