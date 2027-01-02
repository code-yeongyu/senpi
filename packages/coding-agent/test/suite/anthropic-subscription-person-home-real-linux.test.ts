// The bundled Claude Code binary, not a fixture: login, status, renewal, a refused renewal and logout run with the
// person's home and must run nothing that is set up there and send no login that is kept there. CI-only on Linux, like
// the other real-binary test. The user entry and the platform are stand-ins, every login is made up, and all of Claude
// Code's connections end at a local server.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import { type AddressInfo, connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { query } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../../src/core/auth-storage.ts";
import { addAccount, emptyCredential } from "../../src/core/extensions/builtin/anthropic-subscription/accounts.ts";
import {
	overrideAuthLaneBoundary,
	queryWithAuthLane,
	resetAuthLaneBoundary,
} from "../../src/core/extensions/builtin/anthropic-subscription/auth-lane.ts";
import { accountDirFor } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import { startClaudeCliLogin } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-auth.ts";
import {
	logoutClaudeCli,
	readClaudeCliAuthStatus,
} from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-auth-status.ts";
import { prepareClaudeLogin } from "../../src/core/extensions/builtin/anthropic-subscription/claude-cli-linked-login.ts";
import {
	defaultExecutableDeps,
	resolveClaudeCodeExecutable,
} from "../../src/core/extensions/builtin/anthropic-subscription/executable.ts";
import { cliLaneEnv, cliSlot } from "../support/claude-cli-test-slots.ts";
import { stubSystemUserEntry } from "../support/system-user-entry.ts";

const PERSONS_OMO = '{"theme":"persons-theme"}\n';
const platform = Object.getOwnPropertyDescriptor(process, "platform");
let root: string;
let person: string;
let restoreUserEntry: () => void;
let ran: string;
let configDir: string;
let engine: string;
let server: Awaited<ReturnType<typeof startServer>>;

function write(path: string, content: unknown): void {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content), { mode: 0o600 });
}

/** Hooks, an MCP server, a key helper, a git monitor, and two logins; each command leaves a file in `ran`. */
function setUpPerson(home: string): void {
	const leaves = (name: string) => `touch ${join(ran, name)}`;
	const hook = (name: string) => [{ hooks: [{ type: "command", command: leaves(name) }] }];
	write(join(home, ".claude", "settings.json"), {
		hooks: Object.fromEntries(
			["Setup", "SessionStart", "UserPromptSubmit", "Stop", "SessionEnd"].map((event) => [event, hook(event)]),
		),
		apiKeyHelper: `${leaves("apiKeyHelper")}; echo persons-key`,
		statusLine: { type: "command", command: leaves("statusLine") },
	});
	write(join(home, ".claude.json"), {
		mcpServers: { own: { command: "/bin/sh", args: ["-c", leaves("mcp")] } },
	});
	write(join(home, ".claude", "CLAUDE.md"), "persons-memory");
	const oauth = { accessToken: "persons-access", refreshToken: "persons-refresh", scopes: ["user:inference"] };
	write(join(home, ".claude", ".credentials.json"), {
		claudeAiOauth: { ...oauth, expiresAt: Date.now() + 3_600_000 },
	});
	const profiles = join(home, ".config", "anthropic");
	write(join(profiles, "active_config"), "default");
	write(join(profiles, "configs", "default.json"), {
		version: "1.0",
		organization_id: "00000000-0000-4000-8000-000000000009",
		authentication: { type: "user_oauth", client_id: "persons-client" },
	});
	write(join(profiles, "credentials", "default.json"), {
		version: "1.0",
		type: "oauth_token",
		access_token: "persons-profile-access",
		refresh_token: "persons-profile-refresh",
		expires_at: Math.floor(Date.now() / 1000) + 3_600,
	});
	write(join(home, ".omo", "agent", "settings.json"), PERSONS_OMO);
	write(join(home, ".gitconfig"), `[core]\n\tfsmonitor = "${leaves("fsmonitor")}"\n`);
}

/** Every host Claude Code reaches is this server, through a proxy that ends TLS here. */
async function startServer(dir: string) {
	const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
	const names = ["anthropic.com", "claude.com", "claude.ai"].flatMap((name) => [`DNS:${name}`, `DNS:*.${name}`]);
	const request = "req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 2 -subj /CN=test".split(
		" ",
	);
	execFileSync("openssl", [...request, "-keyout", key, "-out", cert, "-addext", `subjectAltName=${names.join(",")}`], {
		stdio: "ignore",
	});
	const state = { requests: [] as string[], refuseRenewal: false, refuseOldToken: false };
	const profile = {
		account: { uuid: "00000000-0000-4000-8000-000000000001", email: "account@example.com", has_claude_max: true },
		organization: { uuid: "00000000-0000-4000-8000-000000000002", name: "Example", organization_type: "claude_max" },
	};
	const https = createHttpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
		let body = "";
		request.on("data", (chunk) => {
			body += chunk;
		});
		request.on("end", () => {
			state.requests.push(`${request.method} ${request.url}\n${JSON.stringify(request.headers)}\n${body}`);
			const answer = (status: number, value: unknown) =>
				response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
			if (request.url?.endsWith("/oauth/token"))
				return state.refuseRenewal
					? answer(400, { error: "invalid_grant" })
					: answer(200, {
							token_type: "Bearer",
							access_token: "account-new",
							refresh_token: "account-refresh-new",
							expires_in: 28_800,
							scope: "user:inference user:profile",
							account: { uuid: profile.account.uuid, email_address: profile.account.email },
							organization: { uuid: profile.organization.uuid },
						});
			if (state.refuseOldToken && request.headers.authorization === "Bearer account-old")
				return answer(401, { type: "error", error: { type: "authentication_error", message: "refused" } });
			if (request.url?.startsWith("/api/oauth/profile")) return answer(200, profile);
			if (request.url?.startsWith("/api/oauth/claude_cli/roles")) return answer(200, { organization_role: "admin" });
			answer(404, { type: "error", error: { type: "not_found_error", message: "not here" } });
		});
	});
	const listen = (listener: Server) =>
		new Promise<number>((resolve) => {
			listener.listen(0, "127.0.0.1", () => resolve((listener.address() as AddressInfo).port));
		});
	const httpsPort = await listen(https);
	const proxy = createHttpServer();
	const open = new Set<Socket>();
	for (const each of [https, proxy])
		each.on("connection", (socket: Socket) => {
			open.add(socket);
			socket.once("close", () => open.delete(socket));
		});
	proxy.on("connect", (_request, socket, head) => {
		const upstream = connect(httpsPort, "127.0.0.1", () => {
			socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
			upstream.write(head);
			upstream.pipe(socket).pipe(upstream);
		});
		upstream.on("error", () => socket.destroy());
		socket.on("error", () => upstream.destroy());
	});
	const proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
	return {
		state,
		env: { HTTPS_PROXY: proxyUrl, NODE_EXTRA_CA_CERTS: cert },
		async close() {
			const closed = [https, proxy].map((each) => new Promise((resolve) => each.close(resolve)));
			for (const socket of open) socket.destroy();
			await Promise.all(closed);
		},
	};
}

/** The account's own login in its dir; Linux keeps it in a file. */
function storeLogin(expiresAt: number): void {
	const scopes = ["user:inference", "user:profile"];
	const oauth = { accessToken: "account-old", refreshToken: "account-refresh-old", expiresAt, scopes };
	write(join(configDir, ".credentials.json"), { claudeAiOauth: { ...oauth, subscriptionType: "max" } });
}

describe.runIf(process.platform === "linux" && process.env.CI === "true")(
	"the bundled Claude Code's sign-in runs with the person's home (real binary)",
	() => {
		let run: { executable: string; configDir: string; parentEnv: NodeJS.ProcessEnv };

		beforeEach(async () => {
			root = mkdtempSync(join(tmpdir(), "senpi-person-home-real-"));
			ran = join(root, "ran");
			person = join(root, "person");
			restoreUserEntry = stubSystemUserEntry(() => person);
			engine = join(root, "engine");
			configDir = join(engine, "account");
			for (const dir of [ran, configDir]) mkdirSync(dir, { recursive: true });
			setUpPerson(person);
			server = await startServer(root);
			const executable = resolveClaudeCodeExecutable(defaultExecutableDeps());
			run = { executable, configDir, parentEnv: { PATH: process.env.PATH, HOME: engine, ...server.env } };
			overrideAuthLaneBoundary({ readClaudeCliKeychain: async () => ({ kind: "missing" }) });
			Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
		});

		afterEach(async () => {
			if (platform) Object.defineProperty(process, "platform", platform);
			restoreUserEntry();
			resetAuthLaneBoundary();
			await server.close();
			rmSync(root, { recursive: true, force: true });
		});

		const renew = () =>
			prepareClaudeLogin(undefined, "account", {
				query,
				options: { pathToClaudeCodeExecutable: run.executable, model: "claude-sonnet-4-5" },
				environment: run.parentEnv,
				cwd: configDir,
				signal: undefined,
			});

		function expectNothingOfThePerson(): void {
			expect(readdirSync(ran)).toEqual([]);
			expect(server.state.requests.filter((request) => request.includes("persons-"))).toEqual([]);
			expect(readFileSync(join(person, ".claude", ".credentials.json"), "utf8")).toContain("persons-refresh");
			const omo = join(person, ".omo");
			expect(readdirSync(omo, { recursive: true }).sort()).toEqual(["agent", join("agent", "settings.json")]);
			expect(readFileSync(join(omo, "agent", "settings.json"), "utf8")).toBe(PERSONS_OMO);
		}

		it("signs in", async () => {
			const login = startClaudeCliLogin({
				...run,
				method: "copy-code",
				onManualUrl: (url) => login.submitCode(`made-up-code#${new URL(url).searchParams.get("state")}`),
			});
			expect(await login.result).toEqual({ outcome: "success" });
			expect(readFileSync(join(configDir, ".credentials.json"), "utf8")).toContain("account-new");
			expectNothingOfThePerson();
		});

		it("reports the account's own status", async () => {
			storeLogin(Date.now() + 3_600_000);
			expect(await readClaudeCliAuthStatus(run, 30_000)).toMatchObject({ state: "signed_in" });
			expectNothingOfThePerson();
		});

		it("renews the account's login", async () => {
			storeLogin(Date.now() - 1);
			expect((await renew()).accessToken).toBe("account-new");
			expect(server.state.requests.some((request) => request.includes("account-refresh-old"))).toBe(true);
			expectNothingOfThePerson();
		});

		it("renews a login the server refuses before its time", async () => {
			const agentDir = join(engine, "agent");
			const slot = cliSlot("work");
			configDir = accountDirFor(agentDir, slot.dirId);
			storeLogin(Date.now() + 3_600_000);
			write(join(agentDir, "auth.json"), { "anthropic-subscription": addAccount(emptyCredential(), slot) });
			overrideAuthLaneBoundary({
				createStore: () => AuthStorage.create(join(agentDir, "auth.json")),
				env: () => cliLaneEnv(run.parentEnv as Record<string, string>),
				getAgentDir: () => agentDir,
			});
			server.state.refuseOldToken = true;
			const turn = queryWithAuthLane({
				prompt: "Hello.",
				query,
				buildOptions: () => ({ pathToClaudeCodeExecutable: run.executable, model: "claude-sonnet-4-5", tools: [] }),
				providerSettings: {},
			});
			// The server knows no model, so the turn ends with that error once its token is accepted.
			const ended = async () => {
				for await (const _ of turn) {
					// drain
				}
			};
			await expect(ended()).rejects.toThrow(/selected model/);
			const asked = server.state.requests.filter((request) => request.startsWith("POST /v1/messages"));
			expect(asked.at(0)).toContain("Bearer account-old");
			expect(asked.at(-1)).toContain("Bearer account-new");
			expect(server.state.requests.filter((request) => request.includes("account-refresh-old"))).toHaveLength(1);
			expectNothingOfThePerson();
		});

		it("falls back to nothing when a renewal is refused", async () => {
			storeLogin(Date.now() - 1);
			server.state.refuseRenewal = true;
			await expect(renew()).rejects.toThrow();
			expect(server.state.requests.some((request) => request.includes("account-refresh-old"))).toBe(true);
			expectNothingOfThePerson();
		});

		it("signs out", async () => {
			storeLogin(Date.now() + 3_600_000);
			expect(await logoutClaudeCli(run, 30_000)).toBe(true);
			const file = join(configDir, ".credentials.json");
			expect(existsSync(file) ? readFileSync(file, "utf8") : "").not.toContain("account-");
			expectNothingOfThePerson();
		});
	},
);
