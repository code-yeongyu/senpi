import { googleGenerativeAIApi } from "../api/google-generative-ai.lazy.ts";
import { lazyOAuth } from "../auth/helpers.ts";
import type { GoogleAntigravityOptions } from "../auth/oauth/google-antigravity.ts";
import { loadGoogleAntigravityOAuth } from "../auth/oauth/load.ts";
import { CLOUD_CODE_DAILY } from "../google-cloud-code-endpoints.ts";
import { createProvider, type Provider } from "../models.ts";
import { googleAntigravityModels } from "./google-antigravity.models.ts";

/** The host supplies its own authorized client. This provider never participates in builtin discovery. */
export function googleAntigravityProvider(options: GoogleAntigravityOptions): Provider<"google-generative-ai"> {
	const name = "Google Antigravity";
	const load = () => loadGoogleAntigravityOAuth(options);
	const oauth = lazyOAuth({ name, isSubscription: true, loginLabel: "Sign in with Google (Antigravity)", load });
	return createProvider({
		id: "google-antigravity",
		name,
		baseUrl: CLOUD_CODE_DAILY,
		auth: {
			oauth: {
				...oauth,
				revoke: async (credential, opts) =>
					(await load()).revoke?.(credential, opts) ?? { status: "remote_revocation_unconfirmed" },
			},
		},
		models: googleAntigravityModels(options.userAgent),
		api: googleGenerativeAIApi(),
	});
}
