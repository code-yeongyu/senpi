import { type Credential, defaultProviderAuthContext } from "@earendil-works/pi-ai";
import {
	type ConfigReferenceReason,
	type ConfigValue,
	configReferenceReasonOf,
} from "@earendil-works/pi-ai/utils/config-reference";
import { resolveConfigReference } from "./config-reference-resolver.ts";
import { configContextEnv } from "./provider-api-key-auth.ts";

/** Where a request looks for a provider's API key, in its order: the stored credential, a pool, the configured key. */
interface ApiKeySources {
	readonly readStored: () => Promise<Credential | undefined>;
	readonly configuredKey: () => ConfigValue | undefined;
	readonly usesPool: () => boolean;
}

/**
 * Why a request would refuse the config reference that holds a provider's API key; undefined when it would not, or
 * when the key is no reference (senpi#9465). The reference is resolved as a request resolves it and the value is
 * dropped. Nothing is kept between calls, so a repaired file counts on the next one.
 */
export async function apiKeyReferenceRefusal(sources: ApiKeySources): Promise<ConfigReferenceReason | undefined> {
	try {
		const credential = await sources.readStored();
		if (credential?.type === "oauth" || credential?.key) return undefined;
		const key = sources.configuredKey();
		if (key === undefined || typeof key === "string" || sources.usesPool()) return undefined;
		const env = await configContextEnv([key], defaultProviderAuthContext(), credential?.env);
		await resolveConfigReference(key, undefined, env);
		return undefined;
	} catch (error) {
		const reason = configReferenceReasonOf(error);
		if (reason === undefined) throw error;
		return reason;
	}
}
