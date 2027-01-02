// omo-desktop-app#9335. Use the actual host and a second process sharing only its agent directory.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { endpoint } from "./rpc-host-endpoint.ts";

const providers = ["anthropic", "openai"];
const remoteIds = providers.map((provider) => provider + "-remote-test-model");
const oneEach = { anthropic: 1, openai: 1 };
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

function savedCatalogModel(providerId: string, id: string): Record<string, unknown> {
	return {
		id,
		name: "Saved model",
		api: providerId === "openai" ? "openai-completions" : "anthropic-messages",
		provider: providerId,
		baseUrl: providerId === "openai" ? "https://api.openai.com/v1" : "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 4096,
	};
}

async function fixture() {
	const root = mkdtempSync(join(tmpdir(), "senpi-model-catalog-"));
	cleanup.push(() => rmSync(root, { recursive: true, force: true }));
	const agentDir = join(root, "agent");
	mkdirSync(agentDir, { mode: 0o700 });
	const store = join(agentDir, "models-store.json");
	const preload = join(root, "redirect.cjs");
	writeFileSync(
		preload,
		// Node entry points can install Undici after preload. Keep the local redirect through that assignment.
		`const target = new URL(process.env.SENPI_TEST_CATALOG_ORIGIN);
// Pause the writer at a deterministic boundary for the crash tests.
if (process.env.SENPI_TEST_CRASH_AFTER_SAVE) {
	const fs = require("node:fs");
	const rename = fs.renameSync;
	fs.renameSync = (from, to) => {
		rename(from, to);
		if (to !== process.env.SENPI_TEST_CRASH_AFTER_SAVE) return;
		// The store frees a dead writer's lock once it is 30 seconds old. Age it instead of waiting.
		fs.utimesSync(to + ".lock", 1, 1);
		process.kill(process.pid, "SIGKILL");
	};
	require("node:module").syncBuiltinESMExports();
}
if (process.env.SENPI_TEST_HOLD_RELEASE) {
	const fs = require("node:fs/promises");
	const remove = fs.rm;
	fs.rm = async (file, options) => {
		if (file === process.env.SENPI_TEST_HOLD_RELEASE) {
			process.stderr.write("catalog waiting to release\\n");
			return new Promise(() => {});
		}
		return remove(file, options);
	};
	require("node:module").syncBuiltinESMExports();
}
let send = globalThis.fetch;
async function localFetch(input, init) {
	const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
	if (url.hostname === "api.anthropic.com" && url.pathname === "/api/oauth/usage") return send(new URL("/usage", target));
	if (url.hostname !== "pi.dev") throw new Error("unexpected outbound request");
	const hold = process.env.SENPI_TEST_HOLD_FETCH;
	if (hold && (hold === "all" || url.pathname.endsWith(hold))) {
		process.stderr.write("catalog waiting to fetch\\n");
		return new Promise(() => {});
	}
	url.protocol = target.protocol;
	url.host = target.host;
	return send(url, init);
}
Object.defineProperty(globalThis, "fetch", {
	configurable: true,
	get: () => localFetch,
	set: (next) => { send = next; },
});`,
		{ mode: 0o600 },
	);
	const counts: Record<string, number> = {};
	const incoming = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const usage = Promise.withResolvers<void>();
	let failure: "HTTP 500" | "disconnect" | undefined;
	const server = createServer(async (request, response) => {
		if (request.url === "/usage") {
			usage.resolve();
			response.end(JSON.stringify({ limits: [] }));
			return;
		}
		const provider = /^\/api\/models\/providers\/([^/?#]+)/u.exec(request.url ?? "")?.[1] ?? "unknown";
		counts[provider] = (counts[provider] ?? 0) + 1;
		if (providers.every((id) => counts[id])) incoming.resolve();
		await release.promise;
		if (failure === "disconnect") {
			response.destroy();
			return;
		}
		if (failure) {
			response.writeHead(500);
			response.end();
			return;
		}
		response.writeHead(200, { "content-type": "application/json", etag: '"catalog-1"' });
		response.end(JSON.stringify([savedCatalogModel(provider, provider + "-remote-test-model")]));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanup.push(async () => {
		release.resolve();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected TCP server");
	const origin = "http://127.0.0.1:" + address.port;

	async function open(
		mode: "flag" | "env" | "offline" | "default" | "hold-release" | "hold-fetch" | "hold-openai" = "flag",
		poll = false,
	) {
		const args = [
			join(import.meta.dirname, "../../dist/cli-main.js"),
			"--mode",
			"rpc",
			"--multi-session",
			"--session-runtime",
			"in-process",
			"--no-extensions",
			"--no-skills",
			"--no-context-files",
		];
		if (mode !== "env" && mode !== "default") args.push("--no-startup-model-catalog-refresh");
		const child = spawn(process.execPath, args, {
			cwd: root,
			env: {
				PATH: process.env.PATH,
				SystemRoot: process.env.SystemRoot,
				HOME: root,
				USERPROFILE: root,
				TMPDIR: root,
				SENPI_CODING_AGENT_DIR: agentDir,
				SENPI_RUNTIME: "node",
				PI_TELEMETRY: "0",
				PI_SKIP_VERSION_CHECK: "1",
				ANTHROPIC_API_KEY: "test-key",
				OPENAI_API_KEY: "test-key",
				NODE_OPTIONS: '--require="' + preload + '"',
				SENPI_TEST_CATALOG_ORIGIN: origin,
				...(mode === "hold-fetch" && { SENPI_TEST_HOLD_FETCH: "all" }),
				...(mode === "hold-openai" && {
					SENPI_TEST_HOLD_FETCH: "/openai",
					SENPI_TEST_CRASH_AFTER_SAVE: store,
				}),
				...(mode === "hold-release" && { SENPI_TEST_HOLD_RELEASE: store + ".refresh.lock" }),
				HTTPS_PROXY: "http://127.0.0.1:1",
				NO_PROXY: "127.0.0.1",
				...(mode === "env" && { SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH: "1" }),
				...(mode === "offline" && { PI_OFFLINE: "1" }),
				...(poll && { CLAUDE_CODE_OAUTH_TOKEN: "env-" + "t".repeat(48) }),
			},
		});
		const fetching = Promise.withResolvers<void>();
		const releasing = Promise.withResolvers<void>();
		let stderr = "";
		child.stderr.on("data", (data) => {
			stderr += data;
			if (stderr.includes("catalog waiting to fetch")) fetching.resolve();
			if (stderr.includes("catalog waiting to release")) releasing.resolve();
		});
		const rpc = endpoint(child.stdout, child.stdin, () => stderr.slice(-800));
		const exited = once(child, "exit");
		async function stop(signal: NodeJS.Signals = "SIGTERM") {
			rpc.dispose();
			if (child.exitCode !== null || child.signalCode !== null) return;
			child.kill(signal);
			await exited;
		}
		cleanup.push(stop);
		const opened = await rpc.request({ type: "open_session", cwd: root });
		expect(opened.success, opened.error).toBe(true);
		const sessionId = opened.data?.sessionId;
		expect(sessionId).toBeDefined();
		async function list(refresh = false) {
			const reply = await rpc.request({ type: "get_available_models", sessionId, ...(refresh && { refresh }) });
			expect(reply.success, reply.error).toBe(true);
			if (!Array.isArray(reply.data?.models)) throw new Error("Expected model list");
			return (reply.data.models as { id: string }[]).map((model) => model.id);
		}
		return {
			stop,
			exited,
			pid: child.pid,
			fetching: fetching.promise,
			releasing: releasing.promise,
			list,
			sessionId,
			rpc,
			changed: () =>
				rpc.wait((record) => record.type === "available_models_changed" && record.sessionId === sessionId),
		};
	}

	// Failed and already-fresh responses emit no event. Watch the lock release, so the assertion
	// covers the entire background request, even when it finishes after the RPC response.
	function diskChange(name: string, ready: () => boolean) {
		return new Promise<void>((resolve) => {
			const watcher = watch(agentDir, (_event, file) => {
				if (file === name && ready()) {
					watcher.close();
					resolve();
				}
			});
			cleanup.push(() => {
				watcher.close();
			});
		});
	}
	return {
		counts,
		store,
		open,
		contending: (pid: number | undefined) =>
			new Promise<void>((resolve) => {
				// Two distinct attempts prove that the first one returned ELOCKED, even if the
				// owner dies while the next attempt is still checking the owner record.
				const attempts = new Set<string>();
				const watcher = watch(agentDir, (_event, file) => {
					if (
						file?.startsWith("models-store.json.refresh.lock." + pid + ".") &&
						file.endsWith(".tmp") &&
						attempts.add(file).size >= 2
					) {
						watcher.close();
						resolve();
					}
				});
				cleanup.push(() => watcher.close());
			}),
		finished: () => diskChange("models-store.json.refresh.lock", () => !existsSync(store + ".refresh.lock")),
		startupSaved: () =>
			diskChange("models-store.json", () => {
				if (!existsSync(store)) return false;
				const entries = JSON.parse(readFileSync(store, "utf8"));
				return providers.every((provider) => entries[provider]?.checkedAt);
			}),
		usage: usage.promise,
		incoming: incoming.promise,
		reply: (fail?: typeof failure) => {
			failure = fail;
			release.resolve();
		},
	};
}

test.each(["flag", "env"] as const)(
	"quiet %s keeps usage polling and serves cached models before refresh",
	async (mode) => {
		const rig = await fixture();
		const host = await rig.open(mode, true);
		const protocol = await host.rpc.request({ type: "get_protocol_info" });
		expect(protocol.data?.capabilities).toContain("model_catalog_refresh_v1");
		await rig.usage;
		expect(rig.counts).toEqual({});
		const changed = host.changed();
		const cached = await host.list(true);
		for (const id of remoteIds) expect(cached).not.toContain(id);
		await rig.incoming;
		expect(rig.counts).toEqual(oneEach);
		rig.reply();
		await changed;
		expect(await host.list()).toEqual(expect.arrayContaining(remoteIds));
		expect(rig.counts).toEqual(oneEach);
	},
);

test("offline returns the saved list without an error or a request", async () => {
	const rig = await fixture();
	const host = await rig.open("offline");
	expect((await host.list(true)).length).toBeGreaterThan(0);
	await host.rpc.request({ type: "get_protocol_info" });
	expect(rig.counts).toEqual({});
	expect(host.rpc.records.some((event) => ["available_models_changed", "rpc_error"].includes(event.type))).toBe(false);
});

test("without the switch startup still asks once per credentialed provider", async () => {
	const rig = await fixture();
	const host = await rig.open("default");
	await rig.incoming;
	// The store now exists. Watch only the atomic replacements, never its initial creation.
	const saved = rig.startupSaved();
	rig.reply();
	await saved;
	expect(rig.counts).toEqual(oneEach);
	const finished = rig.finished();
	await host.list(true);
	await finished;
	expect(rig.counts).toEqual(oneEach);
});

test("a second host joins neither the network request nor its retries and reads the new list", async () => {
	const rig = await fixture();
	const [first, second] = await Promise.all([rig.open(), rig.open()]);
	const changed = first.changed();
	const followerChanged = second.changed();
	const finished = rig.finished();
	await first.list(true);
	await rig.incoming;
	const contending = rig.contending(second.pid);
	expect(await second.list(true)).not.toContain(remoteIds[0]);
	await contending;
	expect(rig.counts).toEqual(oneEach);
	rig.reply();
	await Promise.all([changed, followerChanged, finished]);
	const reread = rig.finished();
	expect(await second.list(true)).toEqual(expect.arrayContaining(remoteIds));
	await reread;
	expect(rig.counts).toEqual(oneEach);
});

test("a refresh never touches the store's lock, even when its writer is dead", async () => {
	const rig = await fixture();
	const host = await rig.open();
	const lock = rig.store + ".lock";
	writeFileSync(rig.store, "{}");
	mkdirSync(lock);
	writeFileSync(lock + ".owner", JSON.stringify({ token: "dead", pid: 2 ** 22 - 3, processStartedAtMs: 1 }));
	const held = statSync(lock).ino;
	const finished = rig.finished();
	rig.reply();
	await host.list(true);
	await finished;
	// Another process could take the lock at any moment: only the store's own stale takeover may remove it.
	expect(statSync(lock, { throwIfNoEntry: false })?.ino).toBe(held);
	expect(existsSync(lock + ".owner")).toBe(true);
	expect(rig.counts).toEqual({});
});

test.each(["hold-fetch", "hold-openai"] as const)(
	"a waiter fetches only the unsaved providers after the owner dies (%s)",
	async (mode) => {
		const rig = await fixture();
		const [first, second] = await Promise.all([rig.open(mode), rig.open("hold-release")]);
		await first.list(true);
		await first.fetching;
		const contending = rig.contending(second.pid);
		await second.list(true);
		await contending;
		if (mode === "hold-openai") {
			// Die after the atomic rename but before dropping the separate store write lock.
			rig.reply();
			await first.exited;
			expect(JSON.parse(readFileSync(rig.store, "utf8")).anthropic.checkedAt).toEqual(expect.any(Number));
		} else {
			expect(rig.counts).toEqual({});
			await first.stop("SIGKILL");
			rig.reply();
		}
		// Even a disk-only pass reaches release. A missing request fails an assertion instead of timing out.
		await second.releasing;
		expect(rig.counts).toEqual(oneEach);
		expect(await second.list()).toEqual(expect.arrayContaining(remoteIds));
	},
);

test("a follower reloads the published list even if the host dies before releasing the lock", async () => {
	const rig = await fixture();
	const [first, second] = await Promise.all([rig.open("hold-release"), rig.open()]);
	await first.list(true);
	await rig.incoming;
	const contending = rig.contending(second.pid);
	const changed = second.changed();
	await second.list(true);
	await contending;
	rig.reply();
	await first.releasing;
	await first.stop("SIGKILL");
	await changed;
	expect(await second.list()).toEqual(expect.arrayContaining(remoteIds));
	expect(rig.counts).toEqual(oneEach);
	expect(existsSync(rig.store + ".refresh.lock")).toBe(false);
});

test("an already-running second host selects a new model directly, before listing it", async () => {
	const rig = await fixture();
	const [first, second] = await Promise.all([rig.open(), rig.open()]);
	expect(rig.counts).toEqual({});
	const changed = first.changed();
	await first.list(true);
	await rig.incoming;
	rig.reply();
	await changed;
	// Desktop lists in A and selects in B. Listing in B first would hide a stale set_model.
	const reply = await second.rpc.request({
		type: "set_model",
		sessionId: second.sessionId,
		provider: "anthropic",
		modelId: remoteIds[0],
		scope: "session",
	});
	expect(reply.success, reply.error).toBe(true);
	expect(reply.data?.id).toBe(remoteIds[0]);
	expect(await second.list()).toEqual(expect.arrayContaining(remoteIds));
	expect(rig.counts).toEqual(oneEach);
});

test.each(["HTTP 500", "disconnect"] as const)(
	"%s persists across host restarts and keeps the saved catalog and validator",
	async (failure) => {
		const rig = await fixture();
		const saved = savedCatalogModel("anthropic", "saved-model");
		writeFileSync(
			rig.store,
			JSON.stringify({
				anthropic: { models: [saved], checkedAt: Date.now() - 5 * 60 * 60_000, etag: '"cached"' },
			}),
		);
		const first = await rig.open();
		expect(rig.counts).toEqual({});
		const finished = rig.finished();
		expect(await first.list(true)).toContain(saved.id);
		await rig.incoming;
		rig.reply(failure);
		await finished;
		expect(rig.counts).toEqual(oneEach);
		const timestamp = failure === "disconnect" ? "transportFailedAt" : "checkedAt";
		expect(JSON.parse(readFileSync(rig.store, "utf8"))).toMatchObject({
			anthropic: { models: [saved], etag: '"cached"', [timestamp]: expect.any(Number) },
			openai: { models: [], [timestamp]: expect.any(Number) },
		});
		await first.stop();
		const second = await rig.open();
		const reread = rig.finished();
		expect(await second.list(true)).toContain(saved.id);
		await reread;
		expect(rig.counts).toEqual(oneEach);
	},
);
