import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { LinkedSignInOwner } from "../../../linked-sign-in.ts";
import { activeBoundary } from "./auth-lane-boundary.ts";
import { accountDirFor, isAccountDir, readClaudeCliLogin } from "./claude-cli-account-dir.ts";
import { buildClaudeSignInEnvironment } from "./claude-cli-environment.ts";
import type { ClaudeCliKeychainRead } from "./claude-cli-keychain.ts";
import { OwnerLoginRefreshTimeout, refreshOwnerLogin } from "./claude-cli-owner-refresh.ts";
import { ClaudeCliTokenSourceLeak, verifyClaudeCliInitialization } from "./claude-cli-token-source.ts";
import { sdkFailure } from "./long-context-retry.ts";
import { separatePersonHome } from "./person-home.ts";
import type { Options, SdkQuery } from "./sdk-boundary.ts";

const LINKED_SIGN_IN_REQUIRED_ERROR =
	"authentication_failed: claude_sign_in_required: The Claude sign-in Dori shares on this computer has expired. " +
	"Open OmO here and send it one message to renew it, or sign in again.";

/** "Not logged in" classifies it as `login_unreadable`: a fact about this process that never blocks the account. */
const SIGN_IN_REQUIRED_ERROR =
	"claude_sign_in_required: Not logged in: the Claude sign-in couldn't be read. Sign in to Claude again.";

/** Why the owner's Claude login could not be used, each told truly. */
const LINKED_LOGIN_ERRORS = {
	missing:
		"authentication_failed: claude_linked_sign_in_missing: There's no Claude sign-in on this computer for Dori " +
		"to use. Sign in to Claude, here or in OmO.",
	unreadable:
		"authentication_failed: claude_linked_sign_in_unreadable: Dori couldn't read your Claude sign-in on this " +
		"computer. Sign in to Claude for this Dori to keep going.",
} as const;

function refreshTimeoutMessage(store: OwnerLogin["store"], timeoutMs: number): string {
	const seconds = Math.ceil(timeoutMs / 1000);
	return store === "keychain"
		? "authentication_failed: claude_linked_sign_in_unreadable: Your Claude sign-in on this computer has expired, " +
				`and Claude didn't finish renewing it within ${seconds} seconds: macOS is likely waiting for you to allow ` +
				"Keychain access. Allow it and try again, or sign in to Claude for this Dori."
		: "authentication_failed: claude_sign_in_required: The Claude sign-in Dori shares on this computer has expired, " +
				`and Claude didn't finish renewing it within ${seconds} seconds. Open OmO here and send it one message to ` +
				"renew it, or sign in again.";
}

/** The account's own sign-in, not a linked one: it stays stored, and the next turn tries again. */
function renewalTimeoutMessage(timeoutMs: number): string {
	return (
		`Claude didn't finish renewing this sign-in within ${Math.ceil(timeoutMs / 1000)} seconds: macOS may be waiting ` +
		"for you to unlock the login keychain or allow access to it. Do that and try again. You're still signed in."
	);
}

/**
 * The owner's login, the store it came from (the file store on Linux and Windows, the macOS Keychain, senpi#7837),
 * and the config dir spelling it was found under: the claude CLI names the Keychain item from the config dir path as
 * spelled, never resolved, so a refresh must run under that same spelling to renew the item the owner's CLI reads.
 */
type OwnerLogin = ClaudeCliKeychainRead & { readonly store: "file" | "keychain"; readonly configDir: string };

/** The owner's account dir: each spelling to look the Keychain item up under, the owner's own first; its real path. */
type OwnerAccountDir = { readonly spellings: readonly string[]; readonly resolved: string };

function ownerAccountDir(owner: LinkedSignInOwner, dirId: string): OwnerAccountDir {
	const spelled = accountDirFor(owner.spelled, dirId);
	const resolved = accountDirFor(owner.resolved, dirId);
	return { spellings: spelled === resolved ? [spelled] : [spelled, resolved], resolved };
}

// Leave time for SDK initialization and the first request. Usage polling still checks the actual deadline.
const TURN_EXPIRY_MARGIN_MS = 120_000;

/**
 * The file store first: anything stored there but unusable (a link, a malformed value) refuses as it is, so the
 * Keychain never stands in for a credential file this engine rejected. Only a missing file consults the Keychain,
 * under the owner's spelling and then the resolved one (senpi#7968); off macOS there is none.
 */
async function readOwnerLogin(dir: OwnerAccountDir): Promise<OwnerLogin> {
	const deadline = activeBoundary.now() + TURN_EXPIRY_MARGIN_MS;
	const [spelled = dir.resolved] = dir.spellings;
	const file = await readClaudeCliLogin(dir.resolved, deadline);
	if (file.kind !== "missing") return { ...file, store: "file", configDir: spelled };
	let store: OwnerLogin["store"] = "file";
	for (const configDir of dir.spellings) {
		const keychain = await activeBoundary.readClaudeCliKeychain(configDir, deadline);
		if (keychain === undefined) break;
		if (keychain.kind !== "missing") return { ...keychain, store: "keychain", configDir };
		store = "keychain";
	}
	return { kind: "missing", store, configDir: spelled };
}

function linkedLoginError(login: Exclude<OwnerLogin, { kind: "token" }>, cause: unknown): Error {
	const options = cause === undefined ? undefined : { cause };
	if (cause instanceof OwnerLoginRefreshTimeout)
		return new Error(refreshTimeoutMessage(login.store, cause.timeoutMs), options);
	if (login.kind === "unreadable") return new Error(LINKED_LOGIN_ERRORS.unreadable, options);
	if (login.kind === "missing" && login.store === "keychain") return new Error(LINKED_LOGIN_ERRORS.missing, options);
	return new Error(LINKED_SIGN_IN_REQUIRED_ERROR, options);
}

/** Any reply will do: the claude CLI renews a stale login before it sends the request. */
const OWNER_REFRESH_PROMPT = "Reply with OK.";

export type OwnerRun = {
	readonly query: SdkQuery;
	readonly options: Options;
	readonly environment: NodeJS.ProcessEnv;
	readonly cwd: string;
	readonly signal: AbortSignal | undefined;
	/** The revision of a login the server refused on this turn: it needs a renewal, whatever its own expiry says. */
	readonly refusedLogin?: string | undefined;
	/** The revision of an expired login of this engine's own store, told before its renewal, which may fail the attempt. */
	readonly onRenewal?: (loginRevision: string) => void;
};

/**
 * Has the claude CLI renew the owner's login inside the owner's own store (senpi#8193): one turn on the owner's
 * account dir with no token injected, no tools, none of the owner's settings, hooks or MCP servers, and no session
 * written (`persistSession: false` is `--no-session-persistence`), so nothing lands in the owner's transcripts or
 * settings. The CLI must report the owner's own login, exactly like an unlinked account's turn (senpi#4436).
 */
async function runOwnerRefresh(configDir: string, run: OwnerRun, signal: AbortSignal): Promise<void> {
	const abortController = new AbortController();
	const abort = (): void => abortController.abort(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	const query = run.query({
		prompt: OWNER_REFRESH_PROMPT,
		options: {
			...(run.options.pathToClaudeCodeExecutable === undefined
				? {}
				: { pathToClaudeCodeExecutable: run.options.pathToClaudeCodeExecutable }),
			...(run.options.model === undefined ? {} : { model: run.options.model }),
			abortController,
			cwd: run.cwd,
			env: await buildClaudeSignInEnvironment(run.environment, { configDir }),
			maxTurns: 1,
			persistSession: false,
			settingSources: [],
			...((await separatePersonHome(run.environment)) === undefined ? {} : { settings: {} }),
			strictMcpConfig: true,
			systemPrompt: "",
			tools: [],
		},
	});
	try {
		if (query.initializationResult) verifyClaudeCliInitialization(await query.initializationResult());
		for await (const message of query) {
			const failure = sdkFailure(message);
			if (failure !== undefined) throw failure;
		}
	} finally {
		signal.removeEventListener("abort", abort);
		query.close();
	}
}

/**
 * A sign-in made while macOS showed no keychain lies in a plain file, which this engine reads first. The file goes once
 * the keychain gives a live login back that belongs to this renewal: it was written during it, or the renewal ended
 * without an error and left the file as it was, or it is the file's own. Until then the file stays, and the sign-in
 * with it. A renewal that was given up deletes nothing: its lock may be somebody else's by then.
 */
async function leaveFileStore(renewal: {
	readonly dir: OwnerAccountDir;
	readonly configDir: string;
	readonly before: ClaudeCliKeychainRead | undefined;
	readonly failed: boolean;
	readonly isSpent: (login: ClaudeCliKeychainRead) => boolean;
	readonly signal: AbortSignal;
}): Promise<void> {
	const { dir, before, signal } = renewal;
	const now = activeBoundary.now();
	const kept = await activeBoundary.readClaudeCliKeychain(renewal.configDir, now);
	if (kept?.kind !== "token") return;
	const file = await readClaudeCliLogin(dir.resolved, now);
	const written = before?.kind === "token" ? before.accessToken !== kept.accessToken : before?.kind !== "unreadable";
	const own = file.kind === "token" && file.accessToken === kept.accessToken;
	if (!own && !(renewal.isSpent(file) && (written || !renewal.failed))) return;
	signal.throwIfAborted();
	await rm(join(dir.resolved, ".credentials.json"), { force: true });
}

/** Only Claude Code exchanges and persists the grant. Both kinds of turn use the same owner lock and
 * re-read the login inside it, including the spelling of the Keychain item to renew. */
async function prepareOwnerLogin(
	dir: OwnerAccountDir,
	run: OwnerRun,
	linked: boolean,
): Promise<{ readonly login: OwnerLogin; readonly renewed: boolean }> {
	let refreshFailure: unknown;
	let refreshing: OwnerLogin | undefined;
	const separate = !linked && (await separatePersonHome(run.environment)) !== undefined;
	const isRefused = (login: ClaudeCliKeychainRead): boolean =>
		separate && login.kind === "token" && loginDigest(dir, login) === run.refusedLogin;
	let refused = false;
	try {
		const login = await refreshOwnerLogin({
			ownerAccountDir: dir.resolved,
			read: async () => {
				const stored = await readOwnerLogin(dir);
				refused = isRefused(stored);
				return refused ? { kind: "stale", store: stored.store, configDir: stored.configDir } : stored;
			},
			refresh: async (signal, current) => {
				refreshing = current;
				if (!linked) run.onRenewal?.((refused ? run.refusedLogin : undefined) ?? loginDigest(dir, current));
				const leavesFile = separate && current.store === "file";
				const before = leavesFile
					? await activeBoundary.readClaudeCliKeychain(current.configDir, activeBoundary.now())
					: undefined;
				try {
					await runOwnerRefresh(current.configDir, run, signal);
				} catch (error) {
					if (error instanceof ClaudeCliTokenSourceLeak || signal.aborted) throw error;
					// The CLI may have saved the login before its model request failed.
					refreshFailure = error;
				}
				if (leavesFile)
					await leaveFileStore({
						dir,
						configDir: current.configDir,
						before,
						failed: refreshFailure !== undefined,
						isSpent: (login) => login.kind === "stale" || isRefused(login),
						signal,
					});
			},
			timeoutMs: activeBoundary.ownerRefreshTimeoutMs,
			signal: run.signal,
			wait: activeBoundary.sleep,
		});
		if (login.kind !== "token") {
			if (linked) throw linkedLoginError(login, refreshFailure);
			// After an attempted rotation, never start another CLI with the unconfirmed grant.
			if (refreshing)
				throw (
					refreshFailure ??
					new Error("Claude Code did not save a renewed login. Try again or run /login anthropic-subscription.")
				);
		}
		return { login, renewed: refreshing !== undefined };
	} catch (error) {
		if (linked && refreshing?.kind === "stale" && error instanceof OwnerLoginRefreshTimeout)
			throw linkedLoginError(refreshing, error);
		if (separate && error instanceof OwnerLoginRefreshTimeout)
			throw new Error(renewalTimeoutMessage(error.timeoutMs), { cause: error });
		throw error;
	}
}

function loginDigest(dir: OwnerAccountDir, login: ClaudeCliKeychainRead): string {
	const digest = createHash("sha256").update(`claude-cli\0${dir.resolved}\0${login.kind}`);
	if (login.kind === "token") digest.update(login.accessToken);
	else if (login.kind === "unreadable" && login.modifiedAt) digest.update(login.modifiedAt);
	return digest.digest("hex");
}

/** Read-only comparison with the revision captured at launch. Opaque metadata alone cannot prove a new login. */
export async function readClaudeLoginRevision(configDir: string): Promise<string | undefined> {
	const dir = { spellings: [configDir], resolved: configDir };
	const login = await readOwnerLogin(dir);
	return login.kind === "token" ? loginDigest(dir, login) : undefined;
}

export type LoginAfterRejection = "replaced" | "opaque" | "unchanged";

/** When the account's sign-in itself ends (its refresh grant), as its store reads now; never refreshes anything. */
export async function readClaudeSignInEnd(
	owner: LinkedSignInOwner | undefined,
	dirId: string,
	accountDir: string,
): Promise<number | undefined> {
	const login = await readOwnerLogin(
		owner ? ownerAccountDir(owner, dirId) : { spellings: [accountDir], resolved: accountDir },
	);
	return login.kind === "token" || login.kind === "stale" ? login.signInEndsAt : undefined;
}

/** A regular account only hands the CLI its directory. A linked one needs a live access token from the
 * owner's store. Both must retire a resident process when the login changes in place (senpi#6511). */
export async function prepareClaudeLogin(owner: LinkedSignInOwner | undefined, dirId: string, run: OwnerRun) {
	const dir = owner ? ownerAccountDir(owner, dirId) : { spellings: [run.cwd], resolved: run.cwd };
	const separate = !owner && (await separatePersonHome(run.environment)) !== undefined;
	let login: OwnerLogin;
	let renewed = false;
	if (owner) {
		login = await readOwnerLogin(dir);
		if (login.kind === "stale" && (await isAccountDir(dir.resolved)))
			({ login } = await prepareOwnerLogin(dir, run, true));
		if (login.kind !== "token") throw linkedLoginError(login, undefined);
	} else {
		// Wait out a linked refresh even if the CLI store is opaque to the engine.
		({ login, renewed } = await prepareOwnerLogin(dir, run, false));
		// The turn runs in the engine's home, where Claude Code finds no login keychain. It needs the token, and is never
		// started without one.
		if (separate && login.kind !== "token") throw new Error(SIGN_IN_REQUIRED_ERROR);
	}
	const credentialDigest = loginDigest(dir, login);
	return {
		credentialDigest,
		// A confirmed empty local store can be compared with a later token; an unreadable store cannot.
		loginRevision: login.kind === "token" || (!owner && login.kind === "missing") ? credentialDigest : undefined,
		accessToken: (owner || separate) && login.kind === "token" ? login.accessToken : undefined,
		signInEndsAt: login.kind === "token" ? login.signInEndsAt : undefined,
		async loginAfterRejection(): Promise<LoginAfterRejection> {
			const latest = await readOwnerLogin(dir);
			if (latest.kind === "token" && loginDigest(dir, latest) !== credentialDigest) return "replaced";
			// Claude Code can't renew a token it was only given. The next attempt renews the login first; a token fresh from
			// a renewal that is refused all the same is the account's own refusal.
			if (separate && (latest.kind === "stale" || (latest.kind === "token" && !renewed))) return "replaced";
			// A linked account must supply a readable token. Only a regular CLI can reopen its own opaque store.
			if (!owner && (latest.kind === "unreadable" || login.kind === "unreadable")) {
				if (latest.modifiedAt && latest.modifiedAt !== login.modifiedAt) return "replaced";
				return "opaque";
			}
			return "unchanged";
		},
	};
}
