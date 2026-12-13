import { googleAntigravityProvider } from "@earendil-works/pi-ai/providers/google-antigravity";
import { APP_NAME, BRAND, VERSION } from "../../../config.ts";
import { bunKeyringBackend, createKeyringSecretStore } from "../../keyring-secret-store.ts";
import type { ExtensionAPI } from "../types.ts";

// Read a single brand namespace. Legacy fallbacks could pair this app with another app's client.
export function configuredAntigravity(env: NodeJS.ProcessEnv, prefix: string) {
	const key = prefix + "_GOOGLE_ANTIGRAVITY";
	if (env[key] !== "1") return undefined;
	const clientId = env[key + "_CLIENT_ID"]?.trim();
	const clientSecret = env[key + "_CLIENT_SECRET"]?.trim();
	if (!clientId || !clientSecret) return undefined;
	return googleAntigravityProvider({
		client: { clientId, clientSecret },
		secretStore: createKeyringSecretStore(APP_NAME, bunKeyringBackend()),
		userAgent:
			env[key + "_USER_AGENT"]?.trim() || (BRAND?.userAgent ?? APP_NAME) + "/" + (BRAND?.displayVersion ?? VERSION),
	});
}

export default function googleAntigravityExtension(pi: ExtensionAPI): void {
	if (!BRAND?.envPrefix) return;
	const provider = configuredAntigravity(process.env, BRAND.envPrefix);
	if (provider) pi.registerProvider(provider);
}
