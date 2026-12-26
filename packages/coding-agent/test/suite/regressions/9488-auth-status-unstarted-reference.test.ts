// senpi#9488: when both status-read places are held by hanging key files, queued healthy files never start and must
// report `not-checked` instead of `timed-out`, in both `get_auth_providers` and `auth check`.
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { runAuthCheck } from "../../../src/cli/auth-check.ts";
import { apiKeyReferenceRefusal } from "../../../src/core/api-key-reference-refusal.ts";
import { rememberConfigReferenceOrigin } from "../../../src/core/config-reference-resolver.ts";
import { FILE_STORAGE_SYNC_LOCK_BUDGET_MS } from "../../../src/core/lockfile-policy.ts";
import { AUTH_CHECK_FILE_WAIT_MS } from "../../../src/core/status-reference-reader.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { makeHarness, makeSink } from "../rpc-connection-harness.ts";
import { referenceRoot } from "./3858-reference-support.ts";

type Row = { id: string; status: { configReferenceReason?: string } };

describe("auth status when read places are full (senpi#9488)", () => {
	let files: ReturnType<typeof referenceRoot>;
	const closers: Array<() => unknown> = [];

	beforeEach(() => {
		files = referenceRoot();
		vi.stubEnv("SENPI_CODING_AGENT_DIR", files.root);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
	});
	afterEach(async () => {
		for (const close of closers.splice(0).reverse()) await close();
		vi.useRealTimers();
		vi.restoreAllMocks();
		syncBuiltinESMExports();
		vi.unstubAllEnvs();
		files.close();
	});

	/** `hanging` files block on per-file gates until released; `closed` settles once a file finishes reading. */
	function keyFiles(names: readonly string[], hanging: readonly string[]) {
		const paths = new Map(names.map((name) => [files.file(name, `synthetic-key-${name}`), name]));
		const started: string[] = [];
		const hungCount = new Set<string>();
		const allHung = Promise.withResolvers<void>();
		const released = new Map(names.map((name) => [name, Promise.withResolvers<void>()]));
		const finished: string[] = [];
		const waitStarted: Array<() => void> = [];
		const waitFinished: Array<() => void> = [];
		const { lstat, open } = fs;
		const holding = new Set(hanging);
		vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof lstat>) => {
			const name = paths.get(String(args[0]));
			if (name !== undefined) {
				started.push(name);
				for (const notify of waitStarted) notify();
			}
			if (name !== undefined && holding.has(name)) {
				hungCount.add(name);
				if (hungCount.size === hanging.length) allHung.resolve();
				await released.get(name)?.promise;
			}
			return lstat(...args);
		}) as typeof lstat);
		vi.spyOn(fs, "open").mockImplementation(async (...args) => {
			const handle = await open(...args);
			const name = paths.get(String(args[0]));
			const close = handle.close.bind(handle);
			if (name !== undefined) {
				handle.close = () =>
					close().finally(() => {
						finished.push(name);
						for (const notify of waitFinished) notify();
					});
			}
			return handle;
		});
		syncBuiltinESMExports();
		const release = (name?: string) => {
			if (name !== undefined) {
				holding.delete(name);
				released.get(name)?.resolve();
				return;
			}
			for (const entry of holding) released.get(entry)?.resolve();
			holding.clear();
		};
		const whenStarted = (name: string) => {
			if (started.includes(name)) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const check = () => {
					if (started.includes(name)) resolve();
				};
				waitStarted.push(check);
			});
		};
		const closed = (name: string, count = 1) => {
			const done = () => finished.filter((entry) => entry === name).length >= count;
			if (done()) return Promise.resolve();
			return new Promise<void>((resolve) => {
				const check = () => {
					if (done()) resolve();
				};
				waitFinished.push(check);
			});
		};
		closers.push(async () => {
			release();
			for (;;) {
				const pending = [...new Set(started)].map((name) =>
					closed(name, started.filter((entry) => entry === name).length),
				);
				if (pending.length > 0) await Promise.all(pending);
				await new Promise<void>((resolve) => setImmediate(resolve));
				if (finished.length >= started.length) break;
			}
		});
		return {
			started,
			whenStarted,
			release,
			allHung: allHung.promise,
			closed,
		};
	}

	function declare(location: "models.json" | "auth.json", names: readonly string[]) {
		const key = (name: string) => ({ $file: join(files.root, name) });
		const stored = location === "auth.json";
		const provider = (name: string) => ({
			baseUrl: "http://127.0.0.1:9/v1",
			api: "openai-completions",
			...(stored ? {} : { apiKey: key(name) }),
			models: [{ id: "fixture-model" }],
		});
		files.file(
			"models.json",
			JSON.stringify({ providers: Object.fromEntries(names.map((name) => [name, provider(name)])) }),
		);
		const credentials = names.map((name) => [name, { type: "api_key", key: key(name) }]);
		files.file("auth.json", JSON.stringify(stored ? Object.fromEntries(credentials) : {}));
	}

	function polling() {
		const harness = makeHarness(files.root, { modelsJsonPath: join(files.root, "models.json") });
		const collected = makeSink();
		const handler = createRpcConnectionHandler(harness.runtimeHost, collected.sink);
		closers.unshift(harness.cleanup, () => handler.dispose());
		return {
			poll: (id: string) => void handler.handleInputLine(JSON.stringify({ id, type: "get_auth_providers" })),
			answered: (id: string) => collected.waitFor((message) => message.id === id),
			reasons(id: string, names: readonly string[]) {
				const response = collected.messages().find((message) => message.id === id);
				if (response === undefined) return undefined;
				const { providers } = response.data as { providers: Row[] };
				return names.map((name) => providers.find((row) => row.id === name)?.status.configReferenceReason);
			},
		};
	}

	describe.each(["models.json", "auth.json"] as const)("declared in %s", (location) => {
		it("reports not-checked in later polls and auth check for an untouched healthy key, then recovers when a slot clears", async () => {
			const names = ["healthy", "stuck-1", "stuck-2"];
			declare(location, names);
			const { started, release, allHung, closed } = keyFiles(names, ["stuck-1", "stuck-2"]);
			const { poll, reasons, answered } = polling();
			const countReads = (target: string) => started.filter((name) => name === target).length;

			// Poll 1: healthy gets a slot and completes before both stuck files saturate MAX_READS=2.
			poll("first");
			await Promise.all([allHung, closed("healthy")]);
			await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS);
			expect(reasons("first", names)).toEqual([undefined, "timed-out", "timed-out"]);
			expect(countReads("healthy")).toBe(1);

			// Poll 2: both places stay full, so healthy waits without starting and answers not-checked.
			poll("second");
			await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS);
			expect(reasons("second", names)).toEqual(["not-checked", "timed-out", "timed-out"]);
			expect(countReads("healthy")).toBe(1);

			// Poll 3: the unstarted wait already spent its 1 s budget, so it answers not-checked without moving time.
			poll("late");
			await answered("late");
			expect(reasons("late", names)).toEqual(["not-checked", "timed-out", "timed-out"]);
			expect(countReads("healthy")).toBe(1);

			// Same-process auth check gets its full AUTH_CHECK_FILE_WAIT_MS budget even after earlier status polls spent theirs.
			await vi.advanceTimersByTimeAsync(AUTH_CHECK_FILE_WAIT_MS);
			let answer: unknown;
			void runAuthCheck(parseArgs(["--provider", "healthy"]), { refresh: false, json: true, credential: false }).then(
				({ result }) => {
					answer = result;
				},
			);
			// Wait for real fs loads inside runAuthCheck to reach the status-read wait timer before moving fake time.
			for (let turn = 0; turn < 200 && vi.getTimerCount() === 0; turn++) {
				await new Promise<void>((resolve) => setImmediate(resolve));
			}
			expect(vi.getTimerCount()).toBe(1);
			await vi.advanceTimersByTimeAsync(AUTH_CHECK_FILE_WAIT_MS - 1);
			expect(answer).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1);
			expect(answer).toEqual({
				status: "invalid",
				provider: "healthy",
				reason: "invalid_state",
				configReferenceReason: "not-checked",
			});
			expect(countReads("healthy")).toBe(1);

			// Once one hanging read ends, healthy takes the freed slot and later polls see it ready again.
			release();
			await Promise.all([closed("healthy", 2), closed("stuck-1"), closed("stuck-2")]);
			await vi.advanceTimersByTimeAsync(0);
			poll("recovered");
			await answered("recovered");
			expect(reasons("recovered", names)).toEqual([undefined, undefined, undefined]);
		});

		it("answers ready in auth check when a place opens within AUTH_CHECK_FILE_WAIT_MS", async () => {
			// Named after stuck-1 / stuck-2 so sorted provider iteration checks the two hanging files first.
			const names = ["stuck-1", "stuck-2", "zz-healthy"];
			declare(location, names);
			const { release, allHung, closed } = keyFiles(names, ["stuck-1", "stuck-2"]);
			const { poll, reasons } = polling();

			poll("first");
			await allHung;
			await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS);
			expect(reasons("first", names)).toEqual(["timed-out", "timed-out", "not-checked"]);

			const check = runAuthCheck(parseArgs(["--provider", "zz-healthy"]), {
				refresh: false,
				json: true,
				credential: false,
			});
			await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS * 2);
			release("stuck-1");
			await closed("stuck-1");
			expect((await check).result).toMatchObject({ status: "ready", provider: "zz-healthy" });
			release("stuck-2");
			await closed("stuck-2");
		});
	});

	it("gives a queued read its full budget after starting before reporting timed-out", async () => {
		const names = ["stuck-1", "stuck-2", "stuck-3"];
		declare("models.json", names);
		const { started, whenStarted, release, allHung, closed } = keyFiles(names, names);
		const { poll, reasons, answered } = polling();

		poll("first");
		// Wait for stuck-1 and stuck-2 to occupy both read slots, leaving stuck-3 queued.
		await Promise.all([whenStarted("stuck-1"), whenStarted("stuck-2")]);
		expect(started).toEqual(["stuck-1", "stuck-2"]);
		await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS / 2);

		// Free stuck-1 at 500 ms so stuck-3 starts then and hangs; Poll 1 cuts off 500 ms later while stuck-3 has not yet used 1 s.
		release("stuck-1");
		await allHung;
		await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS / 2);
		await answered("first");
		expect(reasons("first", names)).toEqual([undefined, "timed-out", "not-checked"]);
		await closed("stuck-1");

		// Wait for Poll 1's remaining stuck-2 holder to finish so only stuck-3 holds a slot during Poll 2.
		release("stuck-2");
		await closed("stuck-2");

		// Poll 2 arrives right after Poll 1 and waits the remaining 500 ms of stuck-3's own 1 s read budget before timing out.
		poll("second");
		await Promise.all([closed("stuck-1", 2), closed("stuck-2", 2)]);
		for (let turn = 0; turn < 200 && vi.getTimerCount() !== 1; turn++) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS / 2 - 1);
		expect(reasons("second", names)).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1);
		await answered("second");
		expect(reasons("second", names)).toEqual([undefined, undefined, "timed-out"]);
		release("stuck-3");
		await closed("stuck-3");
	});

	it("does not report a newly-started healthy read as timed-out across poll boundaries", async () => {
		// Named so sorted provider iteration checks slow-2 and stuck-1 before zz-healthy.
		const names = ["slow-2", "stuck-1", "zz-healthy"];
		declare("models.json", names);
		const { started, whenStarted, release, closed } = keyFiles(names, names);
		const { poll, reasons, answered } = polling();

		poll("first");
		await Promise.all([whenStarted("slow-2"), whenStarted("stuck-1")]);
		expect(started).toEqual(["slow-2", "stuck-1"]);
		// Free slow-2 just 10 ms before Poll 1 expires so zz-healthy starts right at 990 ms, then keeps reading past 1000 ms.
		await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS - 10);
		release("slow-2");
		await closed("slow-2");
		await whenStarted("zz-healthy");
		expect(started).toEqual(["slow-2", "stuck-1", "zz-healthy"]);
		await vi.advanceTimersByTimeAsync(10);
		await answered("first");
		expect(reasons("first", names)).toEqual([undefined, "timed-out", "not-checked"]);

		// Poll 2 joins the in-flight zz-healthy read 5 ms later; it must wait and answer ready once zz-healthy completes.
		await vi.advanceTimersByTimeAsync(5);
		poll("second");
		for (let turn = 0; turn < 200 && vi.getTimerCount() < 2; turn++) {
			await new Promise<void>((resolve) => setImmediate(resolve));
		}
		expect(vi.getTimerCount()).toBe(2);
		await vi.advanceTimersByTimeAsync(10);
		expect(reasons("second", names)).toBeUndefined();
		release("zz-healthy");
		await closed("zz-healthy");
		await answered("second");
		expect(reasons("second", names)).toEqual([undefined, "timed-out", undefined]);
		release("stuck-1");
		await closed("stuck-1");
	});

	it("reports timed-out rather than not-checked on real clocks even when pre-read work precedes markStarted", async () => {
		vi.useRealTimers();
		const names = ["stuck-1", "stuck-2", "zz-queued"];
		const { release, allHung, closed } = keyFiles(names, ["stuck-1", "stuck-2"]);
		const check = (name: string, delayBeforeReadMs = 0) => {
			const reference = { $file: join(files.root, name) };
			rememberConfigReferenceOrigin(reference, {
				origin: join(files.root, "models.json"),
				authority: "trusted",
				field: "provider.apiKey",
			});
			return apiKeyReferenceRefusal({
				readStored: async () => {
					if (delayBeforeReadMs > 0) {
						await new Promise<void>((resolve) => setTimeout(resolve, delayBeforeReadMs));
					}
					return undefined;
				},
				configuredKey: () => reference,
				usesPool: () => false,
				fileWaitMs: 30,
			});
		};

		// Uncontended hanging reads after real wall-clock async delay must report timed-out, not not-checked.
		const first = check("stuck-1", 5);
		const second = check("stuck-2", 5);
		await allHung;
		const queued = check("zz-queued");
		expect(await Promise.all([first, second, queued])).toEqual(["timed-out", "timed-out", "not-checked"]);
		release();
		await Promise.all([closed("stuck-1"), closed("stuck-2")]);
	});

	it("reports not-checked for a $concat reference whose queued file segment cannot start", async () => {
		const names = ["stuck-1", "stuck-2", "concat-queued"];
		const { release, allHung, closed } = keyFiles(names, ["stuck-1", "stuck-2"]);
		const check = (reference: { $file: string } | { $concat: Array<string | { $file: string }> }) => {
			rememberConfigReferenceOrigin(reference, {
				origin: join(files.root, "models.json"),
				authority: "trusted",
				field: "provider.apiKey",
			});
			return apiKeyReferenceRefusal({
				readStored: async () => undefined,
				configuredKey: () => reference,
				usesPool: () => false,
				fileWaitMs: 30,
			});
		};

		const first = check({ $file: join(files.root, "stuck-1") });
		const second = check({ $file: join(files.root, "stuck-2") });
		await allHung;
		const queuedConcat = check({ $concat: ["prefix-", { $file: join(files.root, "concat-queued") }] });
		await vi.advanceTimersByTimeAsync(30);
		expect(await Promise.all([first, second, queuedConcat])).toEqual(["timed-out", "timed-out", "not-checked"]);
		release();
		await Promise.all([closed("stuck-1"), closed("stuck-2")]);
	});
});
