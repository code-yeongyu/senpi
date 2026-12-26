import { type Credential, defaultProviderAuthContext } from "@earendil-works/pi-ai";
import {
	type ConfigReferenceReason,
	type ConfigValue,
	configReferenceReasonOf,
} from "@earendil-works/pi-ai/utils/config-reference";
import type { ConfigReferenceFileReader } from "./config-reference-file.ts";
import { resolveConfigReference } from "./config-reference-resolver.ts";
import { configContextEnv } from "./provider-api-key-auth.ts";
import {
	createStatusReferenceReader,
	ReferenceCheckNotStartedError,
	ReferenceCheckTimeoutError,
} from "./status-reference-reader.ts";

/** Why a key reference is not usable now: refused by the engine, timed out while reading, or not checked because read slots were full. */
export type KeyReferenceProblem = ConfigReferenceReason | "timed-out" | "not-checked";

export type ReadStoredForStatus = (readFile: ConfigReferenceFileReader) => Promise<Credential | undefined>;

/** Where a request looks for a provider's API key, in its order: the stored credential, a pool, the configured key. */
interface ApiKeySources {
	readonly readStored: ReadStoredForStatus;
	readonly configuredKey: () => ConfigValue | undefined;
	readonly usesPool: () => boolean;
	/** How long to wait for the key file; the reader's default when absent. */
	readonly fileWaitMs?: number;
}

/**
 * Why a request would refuse the config reference that holds a provider's API key; undefined when it would not, or
 * when the key is no reference (senpi#9465). The reference is resolved as a request resolves it and the value is
 * dropped. A file that does not answer costs a bounded wait, and nothing is kept once its read has ended, so a repaired
 * file counts on the next call.
 */
export async function apiKeyReferenceRefusal(sources: ApiKeySources): Promise<KeyReferenceProblem | undefined> {
	const readFile = createStatusReferenceReader(sources.fileWaitMs);
	try {
		const credential = await sources.readStored(readFile);
		if (credential?.type === "oauth" || credential?.key) return undefined;
		const key = sources.configuredKey();
		if (key === undefined || typeof key === "string" || sources.usesPool()) return undefined;
		const env = await configContextEnv([key], defaultProviderAuthContext(), credential?.env);
		await resolveConfigReference(key, undefined, env, readFile);
		return undefined;
	} catch (error) {
		if (error instanceof ReferenceCheckNotStartedError) return "not-checked";
		if (error instanceof ReferenceCheckTimeoutError) return "timed-out";
		const reason = configReferenceReasonOf(error);
		if (reason === undefined) throw error;
		return reason;
	}
}
