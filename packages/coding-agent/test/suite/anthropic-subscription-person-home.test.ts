// An app can start the engine with a home of its own. On macOS the login keychain lies below the person's home, so the
// runs that handle the sign-in (login, status, renewal, logout) get that home and nothing the person set up in it; a
// working turn stays in the engine's home and gets the access token.
// Security contract: no real keychain, home or Claude login is used. The user entry, `security` and `claude` are fakes.
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { signOutClaudeCliSlotsForLogout } from "../../src/core/credential-accounts.ts";
import {
	type AnthropicSubscriptionCredential,
	addAccount,
	emptyCredential,
	listAccounts,
} from "../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	overrideAuthLaneBoundary,
	resetAuthLaneBoundary,
} from "../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import {
	accountDirFor,
	removeAccountDir,
} from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import { retireDuplicateAccountDirs } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-retire.ts";
import { writeAccountLink } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-link.ts";
import { startClaudeCliLogin } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-auth.ts";
import { readClaudeCliAuthStatus } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-auth-status.ts";
import {
	buildClaudeCliEnvironment,
	buildClaudeSignInEnvironment,
	claudeSignInArguments,
} from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-environment.ts";
import {
	type ClaudeCliKeychainRead,
	claudeCliKeychainService,
	readClaudeCliKeychainToken,
} from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";
import { prepareClaudeLogin } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-linked-login.ts";
import { classifySdkError } from "../../src/core/extensions/builtin/anthropic-subscription/errors.ts";
import { createOAuthConfig } from "../../src/core/extensions/builtin/anthropic-subscription/oauth-login.ts";
import type {
	Options,
	SDKMessage,
	SdkQuery,
} from "../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";
import { cliLaneEnv, cliSlot } from "../support/claude-cli-test-slots.ts";
import { drain, NOW, ownerAccount, ownLogin, removeLinkedFixtures } from "../support/linked-claude-cli-fixture.ts";
import { stubSystemUserEntry } from "../support/system-user-entry.ts";

const system = vi.hoisted(() => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform");
	const set = (value: string) => Object.defineProperty(process, "platform", { ...platform, value });
	set("darwin"); // Before the modules below load: some read the platform once.
	return {
		set,
		restore: () => platform && Object.defineProperty(process, "platform", platform),
	};
});

const PERSONS_OWN_ITEM = "Claude Code-credentials";
let root: string;
let person: string;
let entryHome: string;
let entryUid: number;
let restoreUserEntry: () => void;
let engine: string;

/** A `security` that answers from files and a `claude` whose logout ends as told; both write down what they were given. */
function fakePrograms(logoutExit = 0) {
	const bin = join(root, "bin");
	const items = join(root, "items");
	mkdirSync(items, { recursive: true });
	mkdirSync(bin, { recursive: true });
	const program = (name: string, body: string) => {
		writeFileSync(join(bin, name), `#!/bin/sh\n${body}`);
		chmodSync(join(bin, name), 0o755);
		return join(bin, name);
	};
	program(
		"security",
		`{ echo "HOME=$HOME"; for a in "$@"; do echo "$a"; done; echo .; } >> "${root}/security.log"
[ "$4" = -s ] && [ -f "${items}/$5" ] || { echo "The specified item could not be found in the keychain." >&2; exit 44; }
[ "$6" = -w ] && cat "${items}/$5"
exit 0
`,
	);
	const claude = program(
		"claude",
		`{ for a in "$@"; do echo "arg $a"; done; env; echo .; } >> "${root}/claude.log"
case "$*" in *"auth status"*) echo '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}';;
*"auth login"*) echo "Login successful.";;
*"auth logout"*) exit ${logoutExit};; esac
`,
	);
	const runs = (name: string) =>
		existsSync(join(root, name))
			? readFileSync(join(root, name), "utf8")
					.split("\n.\n")
					.filter(Boolean)
					.map((run) => run.split("\n"))
			: [];
	return {
		claude,
		items,
		securityRuns: () => runs("security.log"),
		claudeRuns: () =>
			runs("claude.log").map((lines) => ({
				args: lines.filter((line) => line.startsWith("arg ")).map((line) => line.slice(4)),
				env: Object.fromEntries(
					lines.filter((line) => !line.startsWith("arg ")).map((line) => line.split(/=(.*)/s, 2)),
				),
			})),
	};
}

beforeEach(() => {
	system.set("darwin");
	root = mkdtempSync(join(tmpdir(), "senpi-person-home-"));
	person = join(root, "Users", "mina");
	engine = join(person, ".app", "home");
	mkdirSync(engine, { recursive: true });
	entryHome = person;
	entryUid = 1000;
	restoreUserEntry = stubSystemUserEntry(
		() => entryHome,
		() => entryUid,
	);
	vi.stubEnv("HOME", engine);
	vi.stubEnv("USER", "somebody");
	vi.stubEnv("PATH", `${join(root, "bin")}:${process.env.PATH}`);
});

afterEach(() => {
	restoreUserEntry();
	system.restore();
	resetAuthLaneBoundary();
	removeLinkedFixtures();
	rmSync(root, { recursive: true, force: true });
});

describe("the sign-in runs of an engine with its own home", () => {
	it("give login, status and logout the person's home, and no tools, settings or MCP servers", async () => {
		const { claude, claudeRuns } = fakePrograms();
		const agentDir = join(engine, "agent");
		const configDir = accountDirFor(agentDir, "a".repeat(32));
		const parentEnv = { PATH: process.env.PATH, HOME: engine, USER: "somebody", GIT_CONFIG_GLOBAL: "/elsewhere" };
		const run = { executable: claude, configDir, parentEnv };

		expect(await startClaudeCliLogin({ ...run, method: "copy-code" }).result).toEqual({ outcome: "success" });
		expect(await readClaudeCliAuthStatus(run)).toMatchObject({ state: "signed_in" });
		expect(await removeAccountDir({ agentDir, dirId: "a".repeat(32), executable: claude, parentEnv })).toBe(
			"removed",
		);

		const only = ["--tools=", "--setting-sources=", "--settings={}", "--strict-mcp-config"];
		expect(claudeRuns().map(({ args }) => args)).toEqual([
			[...only, "auth", "login", "--claudeai"],
			[...only, "auth", "status", "--json"],
			[...only, "auth", "logout"],
		]);
		for (const { env } of claudeRuns())
			expect(env).toMatchObject({
				HOME: person,
				USER: "mina",
				LOGNAME: "mina",
				CLAUDE_CONFIG_DIR: configDir,
				ANTHROPIC_CONFIG_DIR: join(configDir, "anthropic"),
				CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
				GIT_CONFIG_GLOBAL: "/dev/null",
				GIT_CONFIG_NOSYSTEM: "1",
			});
	});

	it("look up the account dir's keychain item in the person's home, by its exact name and user", async () => {
		const { items, securityRuns } = fakePrograms();
		const dir = join(engine, "agent", "account");
		const service = claudeCliKeychainService(dir);
		expect(service).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/);
		const login = (accessToken: string) => JSON.stringify({ claudeAiOauth: { accessToken } });
		writeFileSync(join(items, PERSONS_OWN_ITEM), login("the person's own"));

		expect(await readClaudeCliKeychainToken(dir, 0)).toEqual({ kind: "missing" });
		writeFileSync(join(items, service), login("account"));
		expect(await readClaudeCliKeychainToken(dir, 0)).toEqual({ kind: "token", accessToken: "account" });

		const lookup = [`HOME=${person}`, "find-generic-password", "-a", "mina", "-s", service];
		expect(securityRuns()).toEqual([lookup, lookup, [...lookup, "-w"]]);
	});

	it("get the person's home when the app starts the engine with an empty home folder or a HOME set to nothing", async () => {
		const { items, securityRuns } = fakePrograms();
		const empty = join(root, "app-data", "home");
		mkdirSync(empty, { recursive: true });
		const dir = join(root, "app-data", "agent", "account");
		writeFileSync(
			join(items, claudeCliKeychainService(dir)),
			JSON.stringify({ claudeAiOauth: { accessToken: "account" } }),
		);
		for (const HOME of [empty, ""]) {
			vi.stubEnv("HOME", HOME);
			const parent = { PATH: "/bin", HOME };
			expect(await buildClaudeSignInEnvironment(parent, { configDir: dir })).toMatchObject({
				HOME: person,
				USER: "mina",
			});
			expect((await buildClaudeCliEnvironment(parent, { configDir: dir })).HOME).toBe(HOME);
			expect(await readClaudeCliKeychainToken(dir, 0)).toEqual({ kind: "token", accessToken: "account" });
		}
		expect(securityRuns().map(([home]) => home)).toEqual(Array(4).fill(`HOME=${person}`));
		expect(readdirSync(empty)).toEqual([]);
	});

	it("leave every other engine's environment and arguments as they were", async () => {
		const own = { PATH: "/bin", HOME: engine, USER: "somebody", GIT_CONFIG_GLOBAL: "/elsewhere" };
		const link = join(root, "link-to-home");
		symlinkSync(person, link);
		const cases: [platform: string, homedir: string, parent: NodeJS.ProcessEnv, uid?: number][] = [
			["darwin", person, { ...own, HOME: person }],
			["darwin", person, { ...own, HOME: link }],
			["darwin", link, { ...own, HOME: person }],
			// `sudo` that keeps HOME: the user entry is root's, whose home holds no sign-in of this engine.
			["darwin", join(root, "var", "root"), { ...own, HOME: person }, 0],
			["darwin", person, { ...own, HOME: `${person}/` }],
			["darwin", person, { PATH: "/bin" }],
			["darwin", "", own],
			["linux", person, own],
			["win32", person, own],
		];
		for (const [platform, homedir, parent, uid = 1000] of cases) {
			system.set(platform);
			entryHome = homedir;
			entryUid = uid;
			const expected = { ...parent, CLAUDE_CONFIG_DIR: "/acct", NO_COLOR: "1", BROWSER: "/helper" };
			const options = { configDir: "/acct", browser: "/helper" };
			expect(await buildClaudeSignInEnvironment(parent, options)).toStrictEqual(expected);
			expect(await buildClaudeCliEnvironment(parent, options)).toStrictEqual(expected);
			expect(await claudeSignInArguments(parent, ["auth", "status"])).toEqual(["auth", "status"]);
		}
	});
});

describe("a sign-out that fails", () => {
	it("removes the account dir and names the item that stays, never the person's own", async () => {
		const { claude, items, claudeRuns, securityRuns } = fakePrograms(1);
		writeFileSync(join(items, PERSONS_OWN_ITEM), "the person's own");
		const agentDir = join(engine, "agent");
		const kept = cliSlot("work", { dirId: "b".repeat(32) });
		const duplicate = accountDirFor(agentDir, "c".repeat(32));
		mkdirSync(duplicate, { recursive: true });
		await writeAccountLink(agentDir, { dirId: "c".repeat(32), name: "work", signedInAt: 1 });
		const reported: string[] = [];

		await retireDuplicateAccountDirs({
			agentDir,
			accounts: [kept],
			readAccounts: async () => [kept],
			env: { PATH: process.env.PATH, HOME: engine, CLAUDE_CODE_EXECUTABLE: claude },
			report: (error) => reported.push(error.message),
		});

		expect(existsSync(duplicate)).toBe(false);
		expect(reported).toHaveLength(1);
		expect(reported[0]).toContain(`(login keychain item "${claudeCliKeychainService(duplicate)}")`);
		expect(claudeRuns().map(({ env }) => env.CLAUDE_CONFIG_DIR)).toEqual([duplicate]);
		expect(securityRuns()).toEqual([]);
		expect(readFileSync(join(items, PERSONS_OWN_ITEM), "utf8")).toBe("the person's own");
	});

	const named = (accountDir: string) => `(login keychain item "${claudeCliKeychainService(accountDir)}")`;

	it.each(["folder", "link"])(
		"names the item in the notice when an account whose dir is a %s is removed",
		async (place) => {
			const { claude } = fakePrograms(1);
			const agentDir = join(engine, "agent");
			const slot = cliSlot("work", { dirId: "d".repeat(32) });
			const accountDir = accountDirFor(agentDir, slot.dirId);
			const elsewhere = join(root, "elsewhere");
			mkdirSync(elsewhere);
			mkdirSync(place === "link" ? join(accountDir, "..") : accountDir, { recursive: true });
			if (place === "link") symlinkSync(elsewhere, accountDir);
			const credential = { "anthropic-subscription": addAccount(emptyCredential(), slot) };
			writeFileSync(join(agentDir, "auth.json"), JSON.stringify(credential), { mode: 0o600 });
			const storage = AuthStorage.create(join(agentDir, "auth.json"));

			const notices = await signOutClaudeCliSlotsForLogout(storage, "anthropic-subscription", {
				PATH: process.env.PATH,
				HOME: engine,
				CLAUDE_CODE_EXECUTABLE: claude,
			});

			expect(notices).toEqual([expect.stringContaining(named(accountDir))]);
			const left = (await storage.read("anthropic-subscription")) as AnthropicSubscriptionCredential | undefined;
			expect(left?.accounts ?? []).toEqual([]);
			expect(existsSync(elsewhere)).toBe(true);
		},
	);

	/** Signs "work" in, over `previous` if there is one; `undo` cancels at the connection test. */
	async function signIn(previous: string | undefined, undo: boolean) {
		const { claude, claudeRuns } = fakePrograms(1);
		const agentDir = join(engine, "agent");
		mkdirSync(agentDir, { recursive: true });
		const authPath = join(agentDir, "auth.json");
		const before =
			previous === undefined
				? emptyCredential()
				: addAccount(emptyCredential(), cliSlot("work", { dirId: previous }));
		writeFileSync(authPath, JSON.stringify({ "anthropic-subscription": before }), { mode: 0o600 });
		if (previous !== undefined) mkdirSync(accountDirFor(agentDir, previous), { recursive: true });
		const storage = AuthStorage.create(authPath);
		const controller = new AbortController();
		const progress: string[] = [];
		const config = createOAuthConfig({
			readCurrent: async () =>
				(await storage.read("anthropic-subscription")) as AnthropicSubscriptionCredential | undefined,
			claudeCli: {
				agentDir: () => agentDir,
				env: () => cliLaneEnv({ PATH: process.env.PATH ?? "", HOME: engine }),
				store: () => storage,
				executable: () => claude,
				connectionTest: async ({ model }) => {
					if (undo) controller.abort();
					return { model, outcome: "ok", at: 0 };
				},
			},
		});
		const login = config.login({
			signal: controller.signal,
			onProgress: (message) => progress.push(message),
			onPrompt: ({ message, signal }) =>
				message.startsWith("Name for this account")
					? Promise.resolve("work")
					: new Promise((_resolve, reject) =>
							signal?.addEventListener("abort", () => reject(new Error("released")), { once: true }),
						),
		});
		if (undo) await expect(login).rejects.toThrow(/cancelled/i);
		else await login;
		const signedOut = claudeRuns().filter(({ args }) => args.includes("logout"));
		return { agentDir, progress, signedOut: signedOut.map(({ env }) => env.CLAUDE_CONFIG_DIR ?? "") };
	}

	it("names the item when a sign-in is undone", async () => {
		const { progress, signedOut } = await signIn(undefined, true);
		expect(signedOut).toHaveLength(1);
		expect(progress.filter((message) => message.includes("undone"))).toEqual([
			expect.stringContaining(named(signedOut[0] ?? "")),
		]);
	});

	it("names the previous item when an account signs in again", async () => {
		const { agentDir, progress, signedOut } = await signIn("e".repeat(32), false);
		const previous = accountDirFor(agentDir, "e".repeat(32));
		expect(signedOut).toEqual([previous]);
		expect(progress.filter((message) => message.includes("previous"))).toEqual([
			expect.stringContaining(named(previous)),
		]);
	});
});

describe("a turn of an engine with its own home", () => {
	type Run = { readonly options: Options; readonly env: Record<string, string | undefined> };
	const answered = { type: "result", subtype: "success", result: "ok" };
	const refused = {
		type: "result",
		subtype: "success",
		is_error: true,
		result: "Failed to authenticate. API Error: 401",
	};
	const visible = {
		type: "stream_event",
		event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "so far" } },
	};

	/** `keychain` is read anew each time; `onRenewal` plays Claude Code renewing the login, `onTurn` answers a turn. */
	function account(
		keychain: { read: ClaudeCliKeychainRead },
		onRenewal: (seat: string) => void = () => {},
		onTurn: (token: string | undefined) => readonly unknown[] = () => [answered],
	) {
		const { ownerSeat } = ownerAccount();
		overrideAuthLaneBoundary({
			env: () => cliLaneEnv({ HOME: engine }),
			readClaudeCliKeychain: async () => keychain.read,
		});
		const file = join(ownerSeat, ".credentials.json");
		const renewals: Run[] = [];
		const turns: Run[] = [];
		const query = ((input: { options?: Options }) => {
			const run = { options: input.options ?? {}, env: { ...input.options?.env } };
			const renewal = run.env.CLAUDE_CODE_OAUTH_TOKEN === undefined;
			(renewal ? renewals : turns).push(run);
			return {
				initializationResult: async () => ({ account: ownLogin }),
				async *[Symbol.asyncIterator](): AsyncGenerator<SDKMessage> {
					if (renewal) onRenewal(ownerSeat);
					for (const message of renewal ? [answered] : onTurn(run.env.CLAUDE_CODE_OAUTH_TOKEN))
						yield message as SDKMessage;
				},
				close() {},
			};
		}) as unknown as SdkQuery;
		const stored = async () =>
			listAccounts(
				(await AuthStorage.create(join(ownerSeat, "..", "..", "auth.json")).read(
					"anthropic-subscription",
				)) as AnthropicSubscriptionCredential,
				() => undefined,
			);
		return { file, ownerSeat, query, renewals, turns, stored };
	}
	const tokens = (runs: readonly Run[]) => runs.map(({ env }) => env.CLAUDE_CODE_OAUTH_TOKEN);
	const token = (accessToken: string): ClaudeCliKeychainRead => ({ kind: "token", accessToken });
	const writeLogin = (file: string, accessToken: string, expiresAt: number) =>
		writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken, expiresAt } }));

	it("stays in the engine's home and gets the access token from the keychain", async () => {
		const { ownerSeat, query, renewals, turns } = account({ read: token("from-keychain") });
		await drain(query);
		expect(renewals).toEqual([]);
		expect(turns).toHaveLength(1);
		expect(turns[0]?.env).toMatchObject({
			HOME: engine,
			CLAUDE_CONFIG_DIR: ownerSeat,
			ANTHROPIC_CONFIG_DIR: join(ownerSeat, "anthropic"),
			CLAUDE_CODE_OAUTH_TOKEN: "from-keychain",
		});
	});

	it.each(["unreadable", "missing"] as const)("starts no Claude at all when the sign-in is %s", async (kind) => {
		const { query, renewals, turns } = account({ read: { kind } });
		const failure = await drain(query).then(
			() => undefined,
			(error: Error) => error,
		);
		expect([...renewals, ...turns]).toEqual([]);
		expect(failure?.message).toContain("Sign in to Claude again");
		// A fact about this process, so the account is not blocked for it.
		expect(classifySdkError(failure).kind).toBe("login_unreadable");
	});

	it("starts no turn when a renewal leaves the sign-in unreadable", async () => {
		const keychain: { read: ClaudeCliKeychainRead } = { read: { kind: "stale" } };
		const { query, renewals, turns } = account(keychain, () => {
			keychain.read = { kind: "unreadable" };
		});
		await expect(drain(query)).rejects.toThrow();
		expect(renewals).toHaveLength(1);
		expect(turns).toEqual([]);
	});

	it("renews in the person's home without tools, settings or MCP servers", async () => {
		const keychain: { read: ClaudeCliKeychainRead } = { read: { kind: "stale" } };
		const { ownerSeat, query, renewals, turns } = account(keychain, () => {
			keychain.read = token("renewed");
		});
		await drain(query);
		expect(renewals).toHaveLength(1);
		expect(renewals[0]?.options).toMatchObject({
			tools: [],
			settingSources: [],
			settings: {},
			strictMcpConfig: true,
		});
		expect(renewals[0]?.env).toMatchObject({
			HOME: person,
			USER: "mina",
			CLAUDE_CONFIG_DIR: ownerSeat,
			ANTHROPIC_CONFIG_DIR: join(ownerSeat, "anthropic"),
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
		});
		expect(turns.map(({ env }) => [env.HOME, env.CLAUDE_CODE_OAUTH_TOKEN])).toEqual([[engine, "renewed"]]);
	});

	it("says what to do when macOS keeps a renewal waiting, and keeps the sign-in", async () => {
		const { query, turns } = account({ read: { kind: "stale" } });
		overrideAuthLaneBoundary({ ownerRefreshTimeoutMs: 1 });
		const stalled = ((input: { options?: Options }) => ({
			...query(input as Parameters<SdkQuery>[0]),
			[Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
		})) as unknown as SdkQuery;
		await expect(drain(stalled)).rejects.toThrow(/unlock the login keychain .* You're still signed in\./);
		expect(turns).toEqual([]);
	});

	it("drops the plain file once the keychain gives the renewed login back, and it does not return", async () => {
		const keychain: { read: ClaudeCliKeychainRead } = { read: { kind: "missing" } };
		const { file, query, renewals, turns } = account(keychain, () => {
			keychain.read = token("renewed");
		});
		writeLogin(file, "from-file", NOW - 1);
		await drain(query);
		expect(existsSync(file)).toBe(false);
		await drain(query);
		expect(existsSync(file)).toBe(false);
		expect(renewals).toHaveLength(1);
		expect(turns.map(({ env }) => env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual(["renewed", "renewed"]);
	});

	it("drops the plain file too when the renewal saved the login and then failed", async () => {
		const keychain: { read: ClaudeCliKeychainRead } = { read: { kind: "missing" } };
		const { file, query, turns } = account(keychain, () => {
			keychain.read = token("renewed");
			throw new Error("the model request failed");
		});
		writeLogin(file, "from-file", NOW - 1);
		await drain(query);
		expect(existsSync(file)).toBe(false);
		expect(turns.map(({ env }) => env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual(["renewed"]);
	});

	it("keeps the plain file when the keychain gives nothing or another login back", async () => {
		const nothing = account({ read: { kind: "missing" } });
		writeLogin(nothing.file, "from-file", NOW - 1);
		await expect(drain(nothing.query)).rejects.toThrow();
		expect(readFileSync(nothing.file, "utf8")).toContain("from-file");
		expect(nothing.turns).toEqual([]);

		const other = account({ read: token("older") }, (seat) =>
			writeLogin(join(seat, ".credentials.json"), "renewed-in-file", NOW + 3_600_000),
		);
		writeLogin(other.file, "from-file", NOW - 1);
		await drain(other.query);
		expect(readFileSync(other.file, "utf8")).toContain("renewed-in-file");
		expect(other.turns.map(({ env }) => env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual(["renewed-in-file"]);
	});

	it("keeps the plain file when the renewal fails and the keychain holds another login, unchanged", async () => {
		const { file, query, turns } = account({ read: token("another") }, () => {
			throw new Error("offline");
		});
		writeLogin(file, "from-file", NOW - 1);
		await expect(drain(query)).rejects.toThrow();
		expect(readFileSync(file, "utf8")).toContain("from-file");
		expect(turns).toEqual([]);
	});

	it("drops a plain file an earlier read-back left, once a renewal ends without an error", async () => {
		const { file, query, turns } = account({ read: token("in-keychain") });
		writeLogin(file, "from-file", NOW - 1);
		await drain(query);
		expect(existsSync(file)).toBe(false);
		expect(tokens(turns)).toEqual(["in-keychain"]);
	});

	it("does not touch the plain file after the renewal was given up", async () => {
		const keychain: { read: ClaudeCliKeychainRead } = { read: { kind: "missing" } };
		const fileAtRenewal: boolean[] = [];
		const { file, ownerSeat, query } = account(keychain, (seat) => {
			fileAtRenewal.push(existsSync(join(seat, ".credentials.json")));
			keychain.read = token("renewed");
		});
		writeLogin(file, "from-file", NOW - 1);
		const run = { query, options: {}, environment: cliLaneEnv({ HOME: engine }), cwd: ownerSeat };
		const givenUp = new AbortController();
		const readBack = Promise.withResolvers<ClaudeCliKeychainRead>();
		overrideAuthLaneBoundary({
			readClaudeCliKeychain: async () => {
				if (fileAtRenewal.length === 0) return keychain.read;
				givenUp.abort();
				return readBack.promise;
			},
		});
		await expect(prepareClaudeLogin(undefined, "account", { ...run, signal: givenUp.signal })).rejects.toThrow();
		overrideAuthLaneBoundary({ readClaudeCliKeychain: async () => keychain.read });
		readBack.resolve(token("renewed"));
		await prepareClaudeLogin(undefined, "account", { ...run, signal: undefined });
		// The second turn still found the file, so it renewed too.
		expect(fileAtRenewal).toEqual([true, true]);
	});

	it.each([
		["ran out during the turn", { kind: "stale" as const }],
		["is refused before its time", { kind: "token" as const, accessToken: "first" }],
	])("renews once and goes on when its token %s", async (_when, afterwards) => {
		const keychain: { read: ClaudeCliKeychainRead } = { read: token("first") };
		const { query, renewals, stored, turns } = account(
			keychain,
			() => {
				keychain.read = token("renewed");
			},
			(given) => {
				if (given !== "first") return [answered];
				keychain.read = afterwards;
				return [refused];
			},
		);
		await drain(query);
		expect(renewals).toHaveLength(1);
		expect(tokens(turns)).toEqual(["first", "renewed"]);
		expect((await stored())[0]?.blockedUntil).toBeUndefined();
	});

	it("moves a refused login from the plain file to the keychain with the renewal", async () => {
		const keychain: { read: ClaudeCliKeychainRead } = { read: { kind: "missing" } };
		const { file, query, turns } = account(
			keychain,
			() => {
				keychain.read = token("renewed");
			},
			(given) => (given === "from-file" ? [refused] : [answered]),
		);
		writeLogin(file, "from-file", NOW + 3_600_000);
		await drain(query);
		expect(tokens(turns)).toEqual(["from-file", "renewed"]);
		expect(existsSync(file)).toBe(false);
	});

	it("does not block the account when the token ran out after the first words, and the next turn renews", async () => {
		const keychain: { read: ClaudeCliKeychainRead } = { read: token("first") };
		const { query, renewals, stored, turns } = account(
			keychain,
			() => {
				keychain.read = token("renewed");
			},
			(given) => {
				if (given !== "first") return [answered];
				keychain.read = { kind: "stale" };
				return [visible, refused];
			},
		);
		await expect(drain(query)).rejects.toThrow("401");
		expect(renewals).toEqual([]);
		expect((await stored())[0]?.blockedUntil).toBeUndefined();
		await drain(query);
		expect(renewals).toHaveLength(1);
		expect(tokens(turns)).toEqual(["first", "renewed"]);
	});

	it("blocks the account when the renewed token is refused too", async () => {
		const keychain: { read: ClaudeCliKeychainRead } = { read: token("first") };
		const { query, renewals, stored, turns } = account(
			keychain,
			() => {
				keychain.read = token("renewed");
			},
			() => [refused],
		);
		await expect(drain(query)).rejects.toThrow("401");
		expect(renewals).toHaveLength(1);
		expect(tokens(turns)).toEqual(["first", "renewed"]);
		expect((await stored())[0]?.blockReason).toBe("auth_error");
	});

	it("keeps the account blocked while the refused token could not be renewed", async () => {
		const { query, renewals, stored, turns } = account(
			{ read: token("first") },
			() => {
				throw new Error("authentication_failed: invalid_grant");
			},
			() => [refused],
		);
		// The CLI still reports its stored login, the very one the server refused.
		overrideAuthLaneBoundary({ claudeCliAuthStatus: async () => ({ state: "signed_in", profile: {} }) });
		await expect(drain(query)).rejects.toThrow("invalid_grant");
		expect((await stored())[0]?.blockReason).toBe("auth_error");
		await expect(drain(query)).rejects.toThrow();
		expect(renewals).toHaveLength(1);
		expect(tokens(turns)).toEqual(["first"]);
	});

	it("goes on with a plain file that is still good", async () => {
		const { file, query, renewals, turns } = account({ read: { kind: "missing" } });
		writeLogin(file, "from-file", NOW + 3_600_000);
		await drain(query);
		expect(renewals).toEqual([]);
		expect(turns.map(({ env }) => env.CLAUDE_CODE_OAUTH_TOKEN)).toEqual(["from-file"]);
		expect(existsSync(file)).toBe(true);
	});
});
