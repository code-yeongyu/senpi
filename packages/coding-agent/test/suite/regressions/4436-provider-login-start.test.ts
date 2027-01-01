import { ProviderScope, runWithProviderScope } from "@earendil-works/pi-ai/node/provider-scope";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { createEventBus } from "../../../src/core/event-bus.ts";
import { resolveClaudeCodeExecutable } from "../../../src/core/extensions/builtin/anthropic-subscription/executable.ts";
import {
	createExtensionRuntime,
	drainPendingProviderRegistrations,
	loadExtensionFromFactory,
} from "../../../src/core/extensions/loader.ts";
import { emitSessionShutdownEvent, ExtensionRunner } from "../../../src/core/extensions/runner.ts";
import type { ExtensionAPI, ProviderLoginStartEvent } from "../../../src/core/extensions/types.ts";
import { ModelRegistry } from "../../../src/core/model-registry.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";

// senpi#4436 S1: a provider login fires the awaited `provider_login_start` event before the login runs, so a
// host extension can acquire the Claude Code binary first and set it; the login then resolves that binary.

const PROVIDER = "login-start-provider";
const PINNED_BINARY = "/opt/pinned/claude";

type Deferred = { promise: Promise<void>; resolve: () => void };
const deferred = (): Deferred => {
	let resolve = () => {};
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
};

/** Synthetic environment: no override, no PATH, no bundled package, until the host handler sets the binary. */
function createHarness(env = new Map<string, string>()) {
	const handlerEntered = deferred();
	const releaseHandler = deferred();
	const events: ProviderLoginStartEvent[] = [];
	const resolvedExecutables: string[] = [];

	const providerExtension = (pi: ExtensionAPI) => {
		pi.registerProvider(PROVIDER, {
			baseUrl: "http://127.0.0.1:1",
			api: "openai-completions",
			apiKey: "$PROVIDER_LOGIN_START_UNUSED",
			models: [
				{
					id: "login-start-model",
					name: "login-start-model",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 1000,
					maxTokens: 100,
				},
			],
			oauth: {
				name: "Login start provider",
				async login() {
					resolvedExecutables.push(
						resolveClaudeCodeExecutable({
							platform: "linux",
							arch: "x64",
							env: (name) => env.get(name),
							resolve: (spec) => {
								throw new Error(`not installed: ${spec}`);
							},
							isFile: (path) => path === PINNED_BINARY,
						}),
					);
					return { access: "a", refresh: "r", expires: Date.now() + 60_000 };
				},
				async refreshToken(credentials) {
					return credentials;
				},
				getApiKey(credentials) {
					return credentials.access;
				},
			},
		});
	};

	const hostExtension = (pi: ExtensionAPI) => {
		pi.on("provider_login_start", async (event) => {
			events.push(event);
			if (event.provider !== PROVIDER) return;
			handlerEntered.resolve();
			await releaseHandler.promise;
			env.set("CLAUDE_CODE_EXECUTABLE", PINNED_BINARY);
		});
	};

	return { env, handlerEntered, releaseHandler, events, resolvedExecutables, providerExtension, hostExtension };
}

async function createModels() {
	const storage = AuthStorage.inMemory();
	const modelRuntime = await ModelRuntime.create({ credentials: storage, modelsPath: null, allowModelNetwork: false });
	return { storage, modelRuntime };
}

/** Loads the extensions and registers their provider, as a `warm` does: no runner ever owns this load. */
async function loadExtensions(
	harness: ReturnType<typeof createHarness>,
	{ modelRuntime }: Awaited<ReturnType<typeof createModels>>,
) {
	const cwd = process.cwd();
	const runtime = createExtensionRuntime();
	const eventBus = createEventBus();
	const extensions = [
		await loadExtensionFromFactory(harness.providerExtension, cwd, eventBus, runtime, "<inline:provider>"),
		await loadExtensionFromFactory(harness.hostExtension, cwd, eventBus, runtime, "<inline:host>"),
	];
	for (const registration of drainPendingProviderRegistrations(runtime)) {
		if (registration.kind === "config") {
			await modelRuntime.registerProvider(registration.name, registration.config, {
				extensionPath: registration.extensionPath,
			});
		}
	}
	return { cwd, runtime, extensions };
}

/** Opens a session on `models`: the load, and the runner that owns it. */
async function openSession(
	harness: ReturnType<typeof createHarness>,
	models: Awaited<ReturnType<typeof createModels>>,
) {
	const { cwd, runtime, extensions } = await loadExtensions(harness, models);
	const registry = new ModelRegistry(models.modelRuntime, models.storage);
	return new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(cwd), registry);
}

async function bootHost(harness: ReturnType<typeof createHarness>) {
	const models = await createModels();
	await openSession(harness, models);
	return models;
}

async function expectHandlerFirst(harness: ReturnType<typeof createHarness>, login: Promise<unknown>) {
	const first = await Promise.race([
		harness.handlerEntered.promise.then(() => "handler entered"),
		login.then(
			() => "login resolved",
			(error: unknown) => `login failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`,
		),
	]);
	expect(first).toBe("handler entered");
}

async function expectLoginWaitsForHandler(harness: ReturnType<typeof createHarness>, login: Promise<unknown>) {
	await expectHandlerFirst(harness, login);
	expect(harness.resolvedExecutables).toEqual([]);
	harness.releaseHandler.resolve();
	await login;
	expect(harness.resolvedExecutables).toEqual([PINNED_BINARY]);
	expect(harness.events.map((event) => event.provider)).toEqual([PROVIDER]);
	expect(harness.events[0]?.type).toBe("provider_login_start");
}

describe("provider_login_start (senpi#4436)", () => {
	it("an RPC login waits for the handler and resolves the executable it set", async () => {
		const harness = createHarness();
		const { storage } = await bootHost(harness);
		const login = storage.login(PROVIDER, {
			onAuth: () => {},
			onDeviceCode: () => {},
			onPrompt: async () => "",
			onSelect: async () => undefined,
		});
		await expectLoginWaitsForHandler(harness, login);
	});

	it("a runtime login (TUI and account commands) waits for the handler and resolves the executable it set", async () => {
		const harness = createHarness();
		const { modelRuntime } = await bootHost(harness);
		const login = modelRuntime.login(PROVIDER, "oauth", {
			signal: new AbortController().signal,
			prompt: async () => "",
			notify: () => {},
		});
		await expectLoginWaitsForHandler(harness, login);
	});

	it("hands the handler the login's abort signal and progress line", async () => {
		const harness = createHarness();
		const { modelRuntime } = await bootHost(harness);
		const controller = new AbortController();
		const progress: string[] = [];
		const login = modelRuntime.login(PROVIDER, "oauth", {
			signal: controller.signal,
			prompt: async () => "",
			notify: (event) => {
				if (event.type === "progress") progress.push(event.message);
			},
		});
		await expectHandlerFirst(harness, login);
		const event = harness.events[0];
		event?.progress("Downloading Claude Code");
		expect(progress).toEqual(["Downloading Claude Code"]);
		expect(event?.signal.aborted).toBe(false);
		controller.abort();
		expect(event?.signal.aborted).toBe(true);
		harness.releaseHandler.resolve();
		await login.catch(() => undefined);
	});
});

// senpi#10204: the sessions of a host share one ModelRuntime, where the last registration of a provider replaces the
// others. The event belongs to the session that runs the login, whoever registered last.
describe("provider_login_start on a host with several extension loads (senpi#10204)", () => {
	type Models = Awaited<ReturnType<typeof createModels>>;
	/** Two loads in one process, so with one environment. */
	const twoLoads = () => {
		const env = new Map<string, string>();
		return [createHarness(env), createHarness(env)] as const;
	};
	const callbacks = {
		onAuth: () => {},
		onDeviceCode: () => {},
		onPrompt: async () => "",
		onSelect: async () => undefined,
	};
	/** Runs a login as a host runs a session's command: inside that session's scope. */
	const loginIn = (scope: ProviderScope, { storage }: Models) =>
		runWithProviderScope(scope, () => storage.login(PROVIDER, callbacks));

	it("reaches the session's handler after a warm registered the provider last", async () => {
		const [own, warm] = twoLoads();
		const models = await createModels();
		const [session, warmed] = [new ProviderScope(), new ProviderScope()];
		await runWithProviderScope(session, () => openSession(own, models));
		await runWithProviderScope(warmed, () => loadExtensions(warm, models));
		warmed.close();

		const login = loginIn(session, models);

		await expectHandlerFirst(own, login);
		own.releaseHandler.resolve();
		await login;
		expect(own.events.map((event) => event.provider)).toEqual([PROVIDER]);
		expect(warm.events).toEqual([]);
	});

	it("reaches the session that logs in, not the one opened last", async () => {
		const [first, second] = twoLoads();
		const models = await createModels();
		const [one, two] = [new ProviderScope(), new ProviderScope()];
		await runWithProviderScope(one, () => openSession(first, models));
		await runWithProviderScope(two, () => openSession(second, models));
		first.releaseHandler.resolve();
		second.releaseHandler.resolve();

		await loginIn(one, models);

		expect([first.events.length, second.events.length]).toEqual([1, 0]);
	});

	// What runs after every answer: a short helper opens, registers the provider once more and ends. Then the sign-in.
	it.each(["a scope of its own", "the session's scope"])(
		"reaches the session's handler after a helper in %s registered last and ended",
		async (where) => {
			const [own, helper] = twoLoads();
			const models = await createModels();
			const session = new ProviderScope();
			const scope = where === "the session's scope" ? session : new ProviderScope();
			await runWithProviderScope(session, () => openSession(own, models));
			const helping = await runWithProviderScope(scope, () => openSession(helper, models));
			await emitSessionShutdownEvent(helping, { type: "session_shutdown", reason: "quit" });
			helping.invalidate();
			if (scope !== session) scope.close();
			own.releaseHandler.resolve();
			helper.releaseHandler.resolve();

			await loginIn(session, models);

			expect([own.events.length, helper.events.length]).toEqual([1, 0]);
		},
	);

	it("reaches the session's own handler when a subagent inside it registered last", async () => {
		const [own, child] = twoLoads();
		const models = await createModels();
		const session = new ProviderScope();
		await runWithProviderScope(session, () => openSession(own, models));
		await runWithProviderScope(session, () => openSession(child, models));
		own.releaseHandler.resolve();
		child.releaseHandler.resolve();

		await loginIn(session, models);

		expect([own.events.length, child.events.length]).toEqual([1, 0]);
	});

	it("reaches the session's new runner after a reload while a subagent is alive", async () => {
		const [before, child] = twoLoads();
		const after = createHarness(child.env);
		const models = await createModels();
		const session = new ProviderScope();
		const old = await runWithProviderScope(session, () => openSession(before, models));
		await runWithProviderScope(session, () => openSession(child, models));
		await old.emit({ type: "session_shutdown", reason: "reload" });
		await runWithProviderScope(session, () => openSession(after, models));
		old.invalidate();
		for (const harness of [before, child, after]) harness.releaseHandler.resolve();

		await loginIn(session, models);

		expect([before.events.length, child.events.length, after.events.length]).toEqual([0, 0, 1]);
	});

	it("reaches the runner that replaced the session's first one on a reload", async () => {
		const [before, after] = twoLoads();
		const models = await createModels();
		const session = new ProviderScope();
		const old = await runWithProviderScope(session, () => openSession(before, models));
		await runWithProviderScope(session, () => openSession(after, models));
		old.invalidate();
		before.releaseHandler.resolve();
		after.releaseHandler.resolve();

		await loginIn(session, models);

		expect([before.events.length, after.events.length]).toEqual([0, 1]);
	});
});
