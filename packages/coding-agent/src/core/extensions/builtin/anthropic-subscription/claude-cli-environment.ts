import { join } from "node:path";
import { stripManagedAuthEnvironment } from "./auth-environment.ts";
import { separatePersonHome } from "./person-home.ts";

/**
 * Host variables that would redirect a `claude` CLI-store account away from its own dir: the secure-store redirect
 * (undocumented, moves only the keychain item), an inherited config dir, and the host's browser.
 */
const HOST_REDIRECT_NAMES = ["CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "BROWSER"] as const;

/** Inherited credentials the CLI reads from a file descriptor; they would beat the account's own login (senpi#4436). */
const INHERITED_CREDENTIAL_DESCRIPTORS = [
	"CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
	"CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR",
] as const;

export type ClaudeCliEnvironmentOptions = {
	/** The account's own config dir; the CLI keys its credential store on this path. */
	readonly configDir: string;
	/** The login's browser helper; omitted for status and logout. */
	readonly browser?: string;
};

/**
 * Environment for every `claude` spawn of a CLI-store account. An inherited `CLAUDE_CODE_OAUTH_TOKEN` or
 * `ANTHROPIC_API_KEY` takes precedence over the stored claude.ai login inside the CLI, so they are stripped with the
 * rest of the managed auth set before the account dir is pinned. An engine with a home of its own also pins the dir
 * Claude Code reads Anthropic profiles from, so every run uses the account's own sign-in and no other.
 */
export async function buildClaudeCliEnvironment(
	parent: NodeJS.ProcessEnv,
	options: ClaudeCliEnvironmentOptions,
): Promise<NodeJS.ProcessEnv> {
	const environment = stripManagedAuthEnvironment(parent);
	for (const name of [...HOST_REDIRECT_NAMES, ...INHERITED_CREDENTIAL_DESCRIPTORS]) delete environment[name];
	environment.CLAUDE_CONFIG_DIR = options.configDir;
	environment.NO_COLOR = "1";
	if (options.browser !== undefined) environment.BROWSER = options.browser;
	if ((await separatePersonHome(parent)) !== undefined)
		environment.ANTHROPIC_CONFIG_DIR = join(options.configDir, "anthropic");
	return environment;
}

/**
 * Environment for the runs that handle the sign-in itself: login, status, renewal, logout. An engine with a home of its
 * own gives only these the person's home, where the login keychain is, with Claude Code's config dirs and memory and
 * git's config set apart from it. In every other case this is `buildClaudeCliEnvironment`, unchanged.
 */
export async function buildClaudeSignInEnvironment(
	parent: NodeJS.ProcessEnv,
	options: ClaudeCliEnvironmentOptions,
): Promise<NodeJS.ProcessEnv> {
	const environment = await buildClaudeCliEnvironment(parent, options);
	const person = await separatePersonHome(parent);
	if (person === undefined) return environment;
	return {
		...environment,
		...person,
		CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
	};
}

/** No tools, no settings (and so no hooks), no MCP servers. `auth` refuses global options that stand behind it. */
const SIGN_IN_ONLY_OPTIONS = ["--tools=", "--setting-sources=", "--settings={}", "--strict-mcp-config"] as const;

export async function claudeSignInArguments(
	parent: NodeJS.ProcessEnv,
	args: readonly string[],
): Promise<readonly string[]> {
	return (await separatePersonHome(parent)) === undefined ? args : [...SIGN_IN_ONLY_OPTIONS, ...args];
}
