import type { PromptCacheTtl } from "./prompt-cache-ttl.ts";
import type { Options, SdkQuery, SDKUserMessage } from "./sdk-boundary.ts";

const ANSWER_TIMEOUT_MS = 5_000;
/** A login can change while a host runs; an answer older than the longer cache lifetime is asked again. */
const REMEMBER_MS = 60 * 60_000;

const remembered = new Map<string, { readonly at: number; readonly ttl: PromptCacheTtl }>();

/**
 * The cache lifetime for Claude Code's own login (senpi#2988). Claude Code writes for an hour on a subscription and for
 * five minutes on an API key, where the longer write costs more, so its account is asked before the first request. It
 * answers from the login alone: no prompt is sent. No answer, or anything but a subscription, means five minutes.
 */
export async function ambientCacheTtl(query: SdkQuery, options: Options, signal: AbortSignal): Promise<PromptCacheTtl> {
	const env = options.env ?? {};
	const key = JSON.stringify([options.pathToClaudeCodeExecutable, env.HOME ?? env.USERPROFILE, env.CLAUDE_CONFIG_DIR]);
	const known = remembered.get(key);
	if (known !== undefined && Date.now() - known.at < REMEMBER_MS) return known.ttl;
	const subscription = await hasSubscription(query, options, signal);
	const ttl = subscription ? "1h" : "5m";
	if (subscription !== undefined) remembered.set(key, { at: Date.now(), ttl });
	return ttl;
}

async function hasSubscription(query: SdkQuery, options: Options, signal: AbortSignal): Promise<boolean | undefined> {
	const over = Promise.withResolvers<undefined>();
	const deadline = setTimeout(() => over.resolve(undefined), ANSWER_TIMEOUT_MS);
	const onAbort = () => over.resolve(undefined);
	signal.addEventListener("abort", onAbort, { once: true });
	const { env, cwd, pathToClaudeCodeExecutable } = options;
	const asked = query({
		prompt: silentPrompt(over.promise),
		options: { env, cwd, pathToClaudeCodeExecutable, settingSources: [], tools: [], persistSession: false },
	});
	try {
		const answer = await Promise.race([asked.initializationResult?.(), over.promise]);
		if (typeof answer !== "object" || answer === null || !("account" in answer)) return undefined;
		const account = answer.account;
		if (typeof account !== "object" || account === null) return undefined;
		return (
			"subscriptionType" in account &&
			typeof account.subscriptionType === "string" &&
			"apiProvider" in account &&
			account.apiProvider === "firstParty"
		);
	} catch {
		// The turn itself reports a login or a program that does not work.
		return undefined;
	} finally {
		clearTimeout(deadline);
		signal.removeEventListener("abort", onAbort);
		over.resolve(undefined);
		asked.close();
	}
}

/** Keeps Claude Code's input open without a message. */
function silentPrompt(until: Promise<unknown>): AsyncIterable<SDKUserMessage> {
	const next = async () => {
		await until;
		return { done: true, value: undefined } as const;
	};
	return { [Symbol.asyncIterator]: () => ({ next }) };
}
