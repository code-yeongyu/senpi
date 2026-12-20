import type { EngineTrustMarker } from "./marker.ts";

// SHA-256 of exactly "# omo-engine-trust-generation v1 user=none\n". The v1 writer
// appends sorted certificates to this header. A fallback can still have explicit
// extras, and a successful selection can be empty, so neither status decides this.
const EMPTY_V1_SHA256 = "17659cfde254958df0e225c203fb917f8d8be1c35ae9e402fecd3ee0a8912e5e";

/** Keep the metadata file for verification and leases, but never send it to Bun's PEM reader. */
export function isEmptyGeneration(marker: EngineTrustMarker): boolean {
	return marker.user === null && marker.sha256 === EMPTY_V1_SHA256;
}
