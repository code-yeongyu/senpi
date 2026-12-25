// senpi#9465: a key file on a mount that never answers held back `get_auth_providers` for every provider, and each
// poll started another read. A blocked read keeps one of the four file threads Node has for the whole process.
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../../../src/cli/args.ts";
import { runAuthCheck } from "../../../src/cli/auth-check.ts";
import { FILE_STORAGE_SYNC_LOCK_BUDGET_MS } from "../../../src/core/lockfile-policy.ts";
import { AUTH_CHECK_FILE_WAIT_MS } from "../../../src/core/status-reference-reader.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { makeHarness, makeSink } from "../rpc-connection-harness.ts";
import { referenceRoot } from "./3858-reference-support.ts";

type Row = { id: string; status: { configReferenceReason?: string } };

describe("auth status while a key file does not answer (senpi#9465)", () => {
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

	/** `hanging` files answer nothing until `release`; `closed` settles when a file has been read to its end. */
	function keyFiles(names: readonly string[], hanging: readonly string[]) {
		const paths = new Map(names.map((name) => [files.file(name, `synthetic-key-${name}`), name]));
		const started: string[] = [];
		const first = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const ends = new Map(names.map((name) => [name, Promise.withResolvers<void>()]));
		const { lstat, open } = fs;
		let holding = true;
		vi.spyOn(fs, "lstat").mockImplementation((async (...args: Parameters<typeof lstat>) => {
			const name = paths.get(String(args[0]));
			if (name !== undefined) started.push(name);
			if (holding && name !== undefined && hanging.includes(name)) {
				first.resolve();
				await released.promise;
			}
			return lstat(...args);
		}) as typeof lstat);
		vi.spyOn(fs, "open").mockImplementation(async (...args) => {
			const handle = await open(...args);
			const end = ends.get(paths.get(String(args[0])) ?? "");
			const close = handle.close.bind(handle);
			if (end) handle.close = () => close().finally(() => end.resolve());
			return handle;
		});
		syncBuiltinESMExports();
		const release = () => {
			holding = false;
			released.resolve();
		};
		closers.push(release);
		return { started, release, firstHangs: first.promise, closed: (name: string) => ends.get(name)?.promise };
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
			/** The reason on each named row, or undefined while the poll has no answer. */
			reasons(id: string, names: readonly string[]) {
				const response = collected.messages().find((message) => message.id === id);
				if (response === undefined) return undefined;
				const { providers } = response.data as { providers: Row[] };
				return names.map((name) => providers.find((row) => row.id === name)?.status.configReferenceReason);
			},
		};
	}

	describe.each(["models.json", "auth.json"] as const)("declared in %s", (location) => {
		it("answers the other rows in time, reads once for three polls, and reads anew once the file answers", async () => {
			const names = ["stuck", "healthy"];
			declare(location, names);
			const { started, release, firstHangs, closed } = keyFiles(names, ["stuck"]);
			const { poll, reasons, answered } = polling();
			const stuckReads = () => started.filter((name) => name === "stuck").length;

			poll("first");
			poll("joins");
			await Promise.all([firstHangs, closed("healthy")]);
			await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS);
			expect(reasons("first", names)).toEqual(["timed-out", undefined]);
			expect(reasons("joins", names)).toEqual(["timed-out", undefined]);

			// The wait for this read is spent, so a later poll answers without the clock moving.
			poll("late");
			await answered("late");
			expect(reasons("late", names)).toEqual(["timed-out", undefined]);
			expect(stuckReads()).toBe(1);

			release();
			await closed("stuck");
			await vi.advanceTimersByTimeAsync(0);
			poll("repaired");
			await answered("repaired");
			expect(reasons("repaired", names)).toEqual([undefined, undefined]);
			expect(stuckReads()).toBe(2);
		});

		it("answers auth check in time, and not with ready", async () => {
			declare(location, ["stuck"]);
			const { firstHangs } = keyFiles(["stuck"], ["stuck"]);
			let answer: unknown;
			void runAuthCheck(parseArgs(["--provider", "stuck"]), { refresh: false, json: true, credential: false }).then(
				({ result }) => {
					answer = result;
				},
			);
			await firstHangs;
			await vi.advanceTimersByTimeAsync(AUTH_CHECK_FILE_WAIT_MS - 1);
			expect(answer).toBeUndefined();
			await vi.advanceTimersByTimeAsync(1);
			expect(answer).toEqual({
				status: "invalid",
				provider: "stuck",
				reason: "invalid_state",
				configReferenceReason: "timed-out",
			});
		});

		it("answers ready in auth check for a file that is slower than a poll may wait", async () => {
			declare(location, ["slow"]);
			const { firstHangs, release } = keyFiles(["slow"], ["slow"]);
			const check = runAuthCheck(parseArgs(["--provider", "slow"]), {
				refresh: false,
				json: true,
				credential: false,
			});
			await firstHangs;
			await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS * 2);
			release();
			expect((await check).result).toMatchObject({ status: "ready", provider: "slow" });
		});
	});

	it("never gives more than two file threads to files that do not answer", async () => {
		const names = ["stuck-1", "stuck-2", "stuck-3", "stuck-4"];
		declare("models.json", names);
		const { started, firstHangs } = keyFiles(names, names);
		const { poll, reasons } = polling();
		poll("all");
		await firstHangs;
		await vi.advanceTimersByTimeAsync(FILE_STORAGE_SYNC_LOCK_BUDGET_MS);
		expect(reasons("all", names)).toEqual(["timed-out", "timed-out", "not-checked", "not-checked"]);
		expect(started.length).toBeLessThanOrEqual(2);
	});
});
