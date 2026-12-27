import { ConnectError } from "./errors.ts";
import type { McpSessionContext } from "./service-types.ts";

/** The session's trust decision read fresh, so a trust withdrawn since the config loaded is seen at once. */
export async function projectTrustedNow(context: McpSessionContext): Promise<boolean> {
	return (await context.refreshProjectTrust?.()) ?? context.isProjectTrusted();
}

/**
 * Checked before every new connection of a server from the project's own MCP config (or the Claude `.mcp.json` it
 * imports): a project whose trust was withdrawn after the config loaded starts nothing more from it. `context` is the
 * live session that declares the server; with none, no trust decision can be read, so nothing is admitted.
 */
export async function admitProjectServer(name: string, context: McpSessionContext | undefined): Promise<void> {
	if (context !== undefined && (await projectTrustedNow(context))) return;
	throw new ConnectError(`MCP server ${name} is configured by the project, and the project is not trusted.`, {
		serverName: name,
		phase: "create",
		retriable: false,
	});
}
