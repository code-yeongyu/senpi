// senpi#9465: a key read through a config reference was reported as ready while the engine would refuse the
// reference, so a client learned of the refusal only from the failed turn's error text.
import { chmodSync, mkdirSync, rmSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { runAuthCheck } from "../../../src/cli/auth-check.ts";
import type { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { settledFallbackLoggers } from "../../../src/core/retry-fallback/log.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { makeHarness, makeSink } from "../rpc-connection-harness.ts";
import { referenceRoot, SECRET } from "./3858-reference-support.ts";

const PROVIDER = "fixture";
const KEY_FILE = "synthetic-key-file";
const OTHER_USER = 2_147_000_000;
const posix = process.platform !== "win32";

type Files = ReturnType<typeof referenceRoot>;
type Location = "models.json" | "auth.json";

/** One row per reason that reading the file can find; `arrange` leaves the key file refused for that reason. */
const REFUSALS: ReadonlyArray<{ reason: string; arrange: (files: Files, path: string) => void; supported?: boolean }> =
	[
		{ reason: "missing", arrange: () => {} },
		{ reason: "empty", arrange: (files) => files.file(KEY_FILE, " \n") },
		{ reason: "oversize", arrange: (files) => files.file(KEY_FILE, "x".repeat(65_537)) },
		{ reason: "invalid-utf8", arrange: (files) => files.file(KEY_FILE, new Uint8Array([0xc0, 0xaf])) },
		{ reason: "non-regular", arrange: (_files, path) => mkdirSync(path, { mode: 0o700 }) },
		// Root reads a file of any mode.
		{
			reason: "unreadable",
			arrange: (files) => files.file(KEY_FILE, SECRET, 0),
			supported: posix && process.getuid?.() !== 0,
		},
		{ reason: "unsafe-permissions", arrange: (files) => files.file(KEY_FILE, SECRET, 0o666), supported: posix },
		{
			// Giving a file to another user needs root, so the engine runs as another user instead.
			reason: "unsafe-owner",
			arrange: (files) => {
				files.file(KEY_FILE);
				vi.spyOn(process, "getuid").mockReturnValue(OTHER_USER);
			},
			supported: posix && process.getuid?.() !== 0,
		},
		{
			// Another file takes the path between the checks and the open.
			reason: "changed",
			arrange: (files, path) => {
				files.file(KEY_FILE);
				const open = fs.open;
				vi.spyOn(fs, "open").mockImplementation(async (...args) => {
					if (args[0] === path) await fs.rename(files.file("replacement"), path);
					return open(...args);
				});
				syncBuiltinESMExports();
			},
			supported: posix,
		},
	];

describe("auth status of a key read through a config reference (senpi#9465)", () => {
	let files: Files;
	let keyPath: string;
	const closers: Array<() => unknown> = [];

	beforeEach(() => {
		files = referenceRoot();
		keyPath = join(files.root, KEY_FILE);
		vi.stubEnv("SENPI_CODING_AGENT_DIR", files.root);
	});
	afterEach(async () => {
		for (const close of closers.splice(0).reverse()) await close();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		vi.unstubAllEnvs();
		// A session creates its fallback log in the background, in the folder removed here.
		await settledFallbackLoggers();
		files.close();
	});

	function declareKey(location: Location, key: unknown = { $file: keyPath }, extra: Record<string, unknown> = {}) {
		const provider = {
			baseUrl: "http://127.0.0.1:9/v1",
			api: "openai-completions",
			...(location === "models.json" ? { apiKey: key } : {}),
			...extra,
			models: [{ id: "fixture-model" }],
		};
		files.file("models.json", JSON.stringify({ providers: { [PROVIDER]: provider } }));
		files.file("auth.json", JSON.stringify(location === "auth.json" ? { [PROVIDER]: { type: "api_key", key } } : {}));
	}

	const authCheck = () =>
		runAuthCheck(parseArgs(["--provider", PROVIDER]), { refresh: false, json: true, credential: false });

	/** One running engine, so a second read shows whether it kept an earlier answer. */
	function engine() {
		const harness = makeHarness(files.root, { modelsJsonPath: join(files.root, "models.json") });
		const collected = makeSink();
		const handler = createRpcConnectionHandler(harness.runtimeHost, collected.sink);
		closers.push(harness.cleanup, () => handler.dispose());
		let request = 0;
		return {
			session: harness.runtimeHost.session,
			async status() {
				const id = `providers-${++request}`;
				await handler.handleInputLine(JSON.stringify({ id, type: "get_auth_providers" }));
				const response = await collected.waitFor((message) => message.id === id, 10_000);
				const { providers } = response.data as { providers: Array<{ id: string; status: unknown }> };
				return providers.find((provider) => provider.id === PROVIDER)?.status;
			},
		};
	}

	async function failedTurn(modelRuntime: ModelRuntime) {
		const model = modelRuntime.getModel(PROVIDER, "fixture-model");
		if (!model) throw new Error("the fixture model is not registered");
		return modelRuntime.completeSimple(model, { messages: [{ role: "user", content: "hello", timestamp: 0 }] });
	}

	const source = { "models.json": "models_json_key", "auth.json": "stored" } as const;

	describe.each(["models.json", "auth.json"] as const)("declared in %s", (location) => {
		for (const { reason, arrange, supported = true } of REFUSALS) {
			it.skipIf(!supported)(`names ${reason} in both answers before any turn`, async () => {
				declareKey(location);
				arrange(files, keyPath);

				const check = await authCheck();
				const status = await engine().status();

				expect(check.result).toEqual({
					status: "invalid",
					provider: PROVIDER,
					reason: "invalid_state",
					configReferenceReason: reason,
				});
				expect(status).toEqual({ configured: true, source: source[location], configReferenceReason: reason });
				const answers = JSON.stringify([check, status]);
				expect(answers).not.toContain(KEY_FILE);
				expect(answers).not.toContain(SECRET);
			});
		}

		it("reads ready again once the file is repaired, in the same engine", async () => {
			declareKey(location);
			const { status } = engine();
			expect(await status()).toMatchObject({ configReferenceReason: "missing" });

			files.file(KEY_FILE);

			expect(await status()).toEqual({ configured: true, source: source[location] });
			expect((await authCheck()).result).toEqual({ status: "ready", provider: PROVIDER, authType: "api_key" });

			rmSync(keyPath);
			expect(await status()).toMatchObject({ configReferenceReason: "missing" });
		});

		it("carries the reason as a typed cause on a failed turn", async () => {
			declareKey(location);
			const { modelRuntime } = engine().session;
			const message = await failedTurn(modelRuntime);

			expect(message).toMatchObject({
				stopReason: "error",
				errorCause: { type: "config_reference", reason: "missing" },
			});
			expect(JSON.stringify(message)).not.toContain(KEY_FILE);
		});
	});

	it("carries the reason when a pool of two accounts fails because both files are missing", async () => {
		declareKey("auth.json");
		const accounts = ["first", "second"].map((name) => ({
			name,
			key: { $file: join(files.root, `${KEY_FILE}-${name}`) },
			addedAt: 1,
			source: "login",
		}));
		files.file("auth.json", JSON.stringify({ [PROVIDER]: { type: "api_key", accounts } }));
		const { modelRuntime } = engine().session;
		await modelRuntime.refresh({ allowNetwork: false });

		expect(await failedTurn(modelRuntime)).toMatchObject({
			stopReason: "error",
			errorCause: { type: "config_reference", reason: "missing" },
		});
	});

	it("names the refused models.json file in both answers when the stored key's variable is not set", async () => {
		declareKey("models.json");
		files.file("auth.json", JSON.stringify({ [PROVIDER]: { type: "api_key", key: "$SENPI_TEST_9465_UNSET" } }));
		expect((await authCheck()).result).toMatchObject({ status: "invalid", configReferenceReason: "missing" });
		expect(await engine().status()).toMatchObject({ configReferenceReason: "missing" });
	});

	it.each(["models.json", "auth.json"] as const)(
		"names an unset $env reference in %s in both answers",
		async (location) => {
			declareKey(location, { $env: "SENPI_TEST_9465_UNSET" });
			expect((await authCheck()).result).toEqual({
				status: "invalid",
				provider: PROVIDER,
				reason: "invalid_state",
				configReferenceReason: "unset",
			});
			expect(await engine().status()).toMatchObject({ configReferenceReason: "unset" });
		},
	);

	it("leaves a runtime key's status alone, which a turn uses instead of the refused file", async () => {
		declareKey("models.json");
		const { session, status } = engine();
		await session.modelRuntime.setRuntimeApiKey(PROVIDER, "synthetic-runtime-key");
		expect(await status()).toEqual({ configured: true, source: "runtime" });
	});

	it("does not refuse a provider whose requests take their keys from a pool, never from the refused file", async () => {
		const slots = { first: { value: "synthetic-pool-key-1" }, second: { value: "synthetic-pool-key-2" } };
		declareKey("models.json", { $file: keyPath }, { credentials: { slots } });
		expect((await authCheck()).result).toEqual({ status: "ready", provider: PROVIDER, authType: "api_key" });
		expect(await engine().status()).toEqual({ configured: true, source: "models_json_key" });
	});

	it.skipIf(!posix)("names a refused file inside a $concat", async () => {
		declareKey("models.json", { $concat: ["prefix-", { $file: keyPath }] });
		chmodSync(files.file(KEY_FILE), 0o660);
		expect((await authCheck()).result).toMatchObject({ configReferenceReason: "unsafe-permissions" });
		expect(await engine().status()).toMatchObject({ configReferenceReason: "unsafe-permissions" });
	});
});
