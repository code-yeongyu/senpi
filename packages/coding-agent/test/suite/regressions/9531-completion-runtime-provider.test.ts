// senpi#9531: eval's completion() must reach a provider that only the session's ModelRuntime knows, as the session's own turns do.
import { createServer, type Server, type ServerResponse } from "node:http";
import { type Api, createAssistantMessageEventStream, fauxAssistantMessage, type Model } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { createCompletionHandler } from "../../../../senpi-codemode/src/completion/handler.ts";
import type { ProviderConfigInput } from "../../../src/core/provider-composer.ts";
import type { ExtensionAPI, ExtensionContext } from "../../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../harness.ts";

type StreamSimple = NonNullable<ProviderConfigInput["streamSimple"]>;

let harness: Harness | undefined;
let server: Server | undefined;

afterEach(async () => {
	harness?.cleanup();
	harness = undefined;
	const closing = server;
	server = undefined;
	if (closing) {
		closing.closeAllConnections();
		await new Promise((resolve) => closing.close(resolve));
	}
});

async function sessionContext(
	modelsJson: Record<string, unknown> | undefined,
	pickModel: (harness: Harness) => Promise<Model<Api> | undefined>,
	extension: (pi: ExtensionAPI) => void = () => {},
): Promise<ExtensionContext> {
	let ctx: ExtensionContext | undefined;
	harness = await createHarness({
		...(modelsJson === undefined ? {} : { modelsJson }),
		extensionFactories: [
			(pi) => {
				pi.on("session_start", (_event, startCtx) => {
					ctx = startCtx;
				});
				extension(pi);
			},
		],
	});
	const model = await pickModel(harness);
	if (!model) throw new Error("the test model was not registered");
	await harness.session.bindExtensions({});
	await harness.session.setModel(model);
	if (!ctx) throw new Error("session_start gave no context");
	return ctx;
}

describe("completion() with a runtime-registered provider", () => {
	const PROVIDER_ID = "runtime-only-completion";
	const API_ID = "runtime-only-completion-api";

	function answer(text: string) {
		const message = fauxAssistantMessage(text);
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "stop", message });
		stream.end(message);
		return stream;
	}

	function sessionOn(streamSimple: StreamSimple, extension?: (pi: ExtensionAPI) => void) {
		return sessionContext(
			undefined,
			async ({ modelRegistry, getModel }) => {
				const model = {
					...getModel(),
					api: API_ID,
					provider: PROVIDER_ID,
					id: "runtime-model",
					name: "Runtime-only model",
					baseUrl: PROVIDER_ID,
				};
				await modelRegistry.modelRuntime.registerProvider(PROVIDER_ID, {
					api: API_ID,
					apiKey: "runtime-key",
					baseUrl: PROVIDER_ID,
					headers: { "x-provider": "configured" },
					models: [model],
					streamSimple,
				});
				return modelRegistry.find(PROVIDER_ID, model.id);
			},
			extension,
		);
	}

	it("answers with the session's model and gives the provider the session's cwd", async () => {
		const seen: { model: string; cwd: string | undefined }[] = [];
		const ctx = await sessionOn((model, _context, options) => {
			seen.push({ model: model.id, cwd: options?.cwd });
			return answer("from the runtime");
		});

		const result = await createCompletionHandler()(ctx)({ prompt: "hi" });

		expect(result).toEqual({
			text: "from the runtime",
			details: { model: `${PROVIDER_ID}/runtime-model`, structured: false },
		});
		expect(seen).toEqual([{ model: "runtime-model", cwd: ctx.cwd }]);
	});

	it("sends no header that a before_provider_headers handler removed", async () => {
		const seen: unknown[] = [];
		const ctx = await sessionOn(
			(_model, _context, options) => {
				seen.push(options?.headers?.["x-provider"]);
				return answer("ok");
			},
			(pi) => {
				pi.on("before_provider_headers", (event) => {
					delete event.headers["x-provider"];
				});
			},
		);

		await createCompletionHandler()(ctx)({ prompt: "hi" });

		expect(seen).toEqual([undefined]);
	});
});

describe("completion() with a built-in API", () => {
	const PROVIDER_ID = "loopback-completion";

	async function sessionOn(respond: (response: ServerResponse) => void) {
		const authorizations: (string | undefined)[] = [];
		const listening = createServer((request, response) => {
			authorizations.push(request.headers.authorization);
			respond(response);
		});
		server = listening;
		await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
		const address = listening.address();
		if (address === null || typeof address === "string") throw new Error("the loopback server has no port");
		const model = {
			id: "loopback-model",
			name: "Loopback model",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 1024,
		};
		const provider = {
			baseUrl: `http://127.0.0.1:${address.port}/v1`,
			api: "openai-completions",
			apiKey: "loopback-key",
			models: [model],
		};
		const ctx = await sessionContext({ providers: { [PROVIDER_ID]: provider } }, async ({ modelRegistry }) =>
			modelRegistry.find(PROVIDER_ID, model.id),
		);
		return { ctx, authorizations };
	}

	it("answers with the provider's own key", async () => {
		const { ctx, authorizations } = await sessionOn((response) => {
			const chunk = (delta: object, finish_reason: string | null) =>
				`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "loopback-model", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
			response.writeHead(200, { "content-type": "text/event-stream" });
			response.end(
				`${chunk({ role: "assistant", content: "from the wire" }, null)}${chunk({}, "stop")}data: [DONE]\n\n`,
			);
		});

		const result = await createCompletionHandler()(ctx)({ prompt: "hi" });

		expect(result).toEqual({
			text: "from the wire",
			details: { model: `${PROVIDER_ID}/loopback-model`, structured: false },
		});
		expect(authorizations).toEqual(["Bearer loopback-key"]);
	});

	it("cancels the request when the session's signal aborts", async () => {
		const arrived = Promise.withResolvers<void>();
		const closed = Promise.withResolvers<void>();
		const { ctx } = await sessionOn((response) => {
			response.on("close", closed.resolve);
			arrived.resolve();
		});
		const controller = new AbortController();
		const aborting: ExtensionContext = Object.create(ctx, { signal: { value: controller.signal } });

		const outcome = expect(createCompletionHandler()(aborting)({ prompt: "hi" })).rejects.toThrow(
			"completion() request aborted.",
		);
		await arrived.promise;
		controller.abort();

		await outcome;
		await closed.promise;
	});
});
