/**
 * The subscription accounts a usage poll can speak for, named exactly as turns name them in the store
 * (senpi#3684): a Claude account by its slot name, a ChatGPT account by its pool slot name (`default` for a
 * single login). The token is read only when a poll is actually due. A Claude account polls with its
 * `CLAUDE_CODE_OAUTH_TOKEN` env token, or, for a claude CLI account, with the access token the CLI keeps in its
 * own store (its credential file, or its Keychain item on macOS, senpi#6361), read as it stands: senpi never refreshes
 * a Claude token (senpi#4436), so an expired one waits for the CLI's next turn. Tokens never leave this module's
 * callers: they go into one request header and nowhere else.
 */
import type { Credential, CredentialStore } from "@earendil-works/pi-ai";
import { listSlots, type PooledCredential } from "@earendil-works/pi-ai/auth/pool/slots";
import {
	type AnthropicSubscriptionCredential,
	emptyCredential,
	envSlotToken,
	isEnvSlot,
	listAccounts,
} from "../extensions/builtin/anthropic-subscription/accounts.ts";
import {
	accountDirFor,
	isAccountDir,
	isValidAccountDirId,
	readClaudeCliLogin,
} from "../extensions/builtin/anthropic-subscription/claude-cli-account-dir.ts";
import type { ClaudeCliKeychainRead } from "../extensions/builtin/anthropic-subscription/claude-cli-keychain.ts";
import type { UsageProvider } from "./usage-endpoints.ts";

/**
 * `undefined`: nothing usable to ask with right now (an expired ChatGPT token a turn will renew). `keychainUnreadable`:
 * the Keychain item could not be read, and trying again can raise the same macOS access prompt. `tokenExpired`: a claude
 * CLI login whose access token is past its expiry; the claude CLI renews it on the account's next turn.
 */
export type AccessResult =
	| { readonly access: string }
	| { readonly error: string }
	| { readonly keychainUnreadable: true }
	| { readonly tokenExpired: true }
	| undefined;

export interface PollAccount {
	readonly provider: UsageProvider;
	readonly account: string;
	/** Named by an auth.json read without its lock: shown with readings already in the cache, never asked about. */
	readonly displayOnly?: true;
	/** The token comes from the process environment, so `/login` cannot replace it (senpi#8540). */
	readonly fromEnv?: true;
	access(signal: AbortSignal): Promise<AccessResult>;
	/** Whether the stored token is past its expiry, where that can be told without asking. */
	expired?(): boolean;
}

/** Why a signed-in account has no reading to show. */
export type UnreadReason =
	| "reading"
	| "no_limits"
	| "token_expired"
	| "keychain_unreadable"
	| "sign_in_required"
	| "no_token";

/** A stored account that no poll can ask about. */
export interface UnaskableAccount {
	readonly provider: UsageProvider;
	readonly account: string;
	readonly reason: Extract<UnreadReason, "sign_in_required" | "no_token">;
}

export interface AccountSources {
	readonly store: Pick<CredentialStore, "read">;
	readonly env: (name: string) => string | undefined;
	readonly now: () => number;
	/** Where the claude CLI account dirs live; without it, only env token accounts are polled. */
	readonly agentDir?: string;
	/** Reads the Keychain item the claude CLI keeps for a config dir on macOS; without it, only its file is read. */
	readonly readClaudeCliKeychain?: (configDir: string, now: number) => Promise<ClaudeCliKeychainRead | undefined>;
}

export const SIGN_IN_NEEDED = "auth stale - run /login";
/** A refused env token: only a different `CLAUDE_CODE_OAUTH_TOKEN` can change the answer, not `/login`. */
export const ENV_TOKEN_REFUSED = "limits unavailable for this token";
/** The endpoint doesn't serve this kind of sign-in (Sign in with ChatGPT): a new one gets the same answer (senpi#7117). */
export const SIGN_IN_WITHOUT_LIMITS = "limits can't be read for this kind of sign-in";

export async function listPollAccounts(sources: AccountSources): Promise<PollAccount[]> {
	const [claude, chatgpt] = await Promise.all([
		sources.store.read("anthropic-subscription"),
		sources.store.read("chatgpt-subscription"),
	]);
	return [...claudeAccounts(claude, sources), ...chatgptAccounts(chatgpt, sources.now)];
}

/** The stored accounts `listPollAccounts` leaves out, each with the reason. */
export async function listUnaskableAccounts(sources: AccountSources): Promise<UnaskableAccount[]> {
	const [claude, chatgpt] = await Promise.all([
		sources.store.read("anthropic-subscription"),
		sources.store.read("chatgpt-subscription"),
	]);
	const claudeSlots = listAccounts(claudeCredential(claude), sources.env).flatMap((slot): UnaskableAccount[] => {
		if (isEnvSlot(slot)) return [];
		if (slot.signInRequired !== undefined)
			return [{ provider: "anthropic-subscription", account: slot.name, reason: "sign_in_required" }];
		return sources.agentDir === undefined || !isValidAccountDirId(slot.dirId)
			? [{ provider: "anthropic-subscription", account: slot.name, reason: "no_token" }]
			: [];
	});
	const chatgptSlots = chatgpt?.type === "oauth" ? listSlots(chatgpt as PooledCredential) : [];
	return [
		...claudeSlots,
		...chatgptSlots.flatMap((slot): UnaskableAccount[] =>
			slot.access ? [] : [{ provider: "chatgpt-subscription", account: slot.name, reason: "no_token" }],
		),
	];
}

function claudeCredential(stored: Credential | undefined): AnthropicSubscriptionCredential {
	return stored?.type === "oauth" ? (stored as AnthropicSubscriptionCredential) : emptyCredential();
}

function claudeAccounts(stored: Credential | undefined, sources: AccountSources): PollAccount[] {
	return listAccounts(claudeCredential(stored), sources.env).flatMap((slot): PollAccount[] => {
		if (isEnvSlot(slot)) {
			return [
				{
					provider: "anthropic-subscription",
					account: slot.name,
					fromEnv: true,
					async access() {
						const token = envSlotToken(sources.env, slot.name);
						return token === undefined ? undefined : { access: token };
					},
				},
			];
		}
		const agentDir = sources.agentDir;
		if (agentDir === undefined || slot.signInRequired !== undefined || !isValidAccountDirId(slot.dirId)) return [];
		const accountDir = accountDirFor(agentDir, slot.dirId);
		return [
			{
				provider: "anthropic-subscription",
				account: slot.name,
				async access() {
					const file = await readClaudeCliLogin(accountDir, sources.now());
					if (file.kind === "token") return { access: file.accessToken };
					if (file.kind === "stale") return { tokenExpired: true };
					// The Keychain never stands in for a credential file or a linked account dir this engine rejects.
					if (file.kind !== "missing" || !(await isAccountDir(accountDir))) return undefined;
					const keychain = await sources.readClaudeCliKeychain?.(accountDir, sources.now());
					if (keychain?.kind === "token") return { access: keychain.accessToken };
					if (keychain?.kind === "stale") return { tokenExpired: true };
					return keychain?.kind === "unreadable" ? { keychainUnreadable: true } : undefined;
				},
			},
		];
	});
}

function chatgptAccounts(stored: Credential | undefined, now: () => number): PollAccount[] {
	if (stored?.type !== "oauth") return [];
	return listSlots(stored as PooledCredential).flatMap((slot) => {
		const { access, expires } = slot;
		if (access === undefined || access === "") return [];
		const expired = () => expires !== undefined && now() >= expires;
		return [
			{
				provider: "chatgpt-subscription" as const,
				account: slot.name,
				expired,
				async access() {
					return expired() ? undefined : { access };
				},
			},
		];
	});
}
