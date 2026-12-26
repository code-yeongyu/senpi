// One role per OS process, all on one stored sign-in: `sign-in` replaces it, `refresh` renews it, `session` keeps a
// session open and runs one tool call when the parent asks for it.
import { beginAuthorization, completeAuthorization } from "../../../src/core/extensions/builtin/mcp/auth/oauth.ts";
import { McpOAuthProvider } from "../../../src/core/extensions/builtin/mcp/auth/oauth-provider.ts";
import { McpRefreshManager } from "../../../src/core/extensions/builtin/mcp/auth/oauth-refresh.ts";
import { McpTokenStore } from "../../../src/core/extensions/builtin/mcp/auth/token-store.ts";
import { fingerprintSecret } from "../../../src/core/extensions/builtin/mcp/log.ts";
import { McpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import { capturingPi, registeredTool } from "./register-call.ts";

const [role, agentDir = "", cwd = "", serverUrl = "", toolName = ""] = process.argv.slice(2);
const store = new McpTokenStore({ agentDir, serverName: "fx", serverUrl });
const provider = new McpOAuthProvider({
	serverName: "fx",
	serverUrl,
	store,
	clientId: "shared-client",
	redirectUrl: "http://127.0.0.1:8123/callback",
});

async function signIn(): Promise<void> {
	await store.update(() => undefined);
	const { authorizationUrl } = await beginAuthorization(provider);
	if (authorizationUrl === undefined) throw new Error("the sign-in named no authorization URL");
	const response = await fetch(authorizationUrl, { redirect: "manual" });
	await completeAuthorization(provider, response.headers.get("location") ?? "");
}

async function refresh(): Promise<void> {
	const accessToken = store.read()?.accessToken;
	if (accessToken === undefined) throw new Error("there is no sign-in to renew");
	await new McpRefreshManager(provider).refresh({ rejectedTokenFingerprint: fingerprintSecret(accessToken) });
}

async function session(): Promise<void> {
	const service = new McpService();
	const pi = capturingPi();
	const asked = new Promise<void>((resolve) => process.once("message", () => resolve()));
	try {
		await service.attachSession(
			{ type: "session_start", reason: "startup" },
			{ cwd, isProjectTrusted: () => true },
			pi,
			{ agentDir },
		);
		const settled = await service.whenAttachSettled(10_000);
		process.send?.({ event: "ready", settled, tools: [...pi.toolDefinitions.keys()] });
		await asked;
		const tool = registeredTool(pi, toolName);
		const result = await Reflect.apply(tool.execute, tool, ["first-call", { value: "one" }, undefined, undefined]);
		process.send?.({ event: "result", result });
	} finally {
		await service.dispose("quit");
		process.disconnect?.();
	}
}

switch (role) {
	case "sign-in":
		await signIn();
		break;
	case "refresh":
		await refresh();
		break;
	case "session":
		await session();
		break;
	default:
		throw new Error(`unknown role ${role}`);
}
