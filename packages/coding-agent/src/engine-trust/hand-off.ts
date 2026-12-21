import { adoptedEngineTrust } from "./adopted.ts";
import type { EnvironmentEntries } from "./environment-names.ts";
import { buildTrustLaunchEnvironment } from "./launch-environment.ts";
import type { EngineTrustMarker } from "./marker.ts";

/**
 * The entries a daemon or handover successor is forced to receive: the generation, a marker with
 * an empty `restore` (a daemon's allowlist must not be bypassed by restored values) and no hop
 * (a hand-off may still make one trust exec of its own). A host child inherits its supervisor's
 * environment, so apply the same removals to that base rather than overlaying a partial result.
 */
export function engineTrustHandOffEnvironment(
	marker: EngineTrustMarker,
	platform: NodeJS.Platform,
	base: EnvironmentEntries = {},
): Record<string, string> {
	return buildTrustLaunchEnvironment(base, { marker: { ...marker, restore: {} }, hop: false, platform });
}

/**
 * Initial daemons and successors add these entries to their allowlisted environment. Host children
 * apply engineTrustHandOffEnvironment to their inherited environment instead. An engine that arrives
 * without the generation can re-exec and lose the startup pipe (senpi#6312).
 */
export function adoptedEngineTrustHandOff(platform: NodeJS.Platform = process.platform): Record<string, string> {
	const marker = adoptedEngineTrust();
	return marker === undefined ? {} : engineTrustHandOffEnvironment(marker, platform);
}
