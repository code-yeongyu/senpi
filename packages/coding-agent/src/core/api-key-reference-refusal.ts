import type { Credential } from "@earendil-works/pi-ai";
import {
	type ConfigReferenceReason,
	type ConfigValue,
	configReferenceReasonOf,
} from "@earendil-works/pi-ai/utils/config-reference";

/** Where a request looks for a provider's API key, in its order: the stored credential, a pool, the configured key. */
interface ApiKeySources {
	readonly readStored: () => Promise<Credential | undefined>;
	readonly configuredKey: () => ConfigValue | undefined;
	readonly usesPool: () => Promise<boolean>;
	readonly resolveConfigured: (key: ConfigValue, credential: Credential | undefined) => Promise<unknown>;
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
		if (key === undefined || typeof key === "string" || (await sources.usesPool())) return undefined;
		await sources.resolveConfigured(key, credential);
		return undefined;
	} catch (error) {
		const reason = configReferenceReasonOf(error);
		if (reason === undefined) throw error;
		return reason;
	}
}
