import { brandEnvNames } from "./brand.ts";

const SKIP_STARTUP_CATALOG_REFRESH_ENV = "SKIP_STARTUP_MODEL_CATALOG_REFRESH";

function isTruthyEnvFlag(value: string | undefined): boolean {
	if (value === undefined || value === "") return false;
	return (
		value === "1" || value.toLowerCase() === "true" || value.toLowerCase() === "yes" || value.toLowerCase() === "on"
	);
}

/**
 * Whether automatic catalog requests at host or session start are off. The host option
 * (`--no-startup-model-catalog-refresh`, or a launch spec's `core.no_startup_model_catalog_refresh`)
 * sets a brand-prefixed environment variable visible to workers, and the environment variable
 * (`OMO_SKIP_STARTUP_MODEL_CATALOG_REFRESH`/`SENPI_SKIP_STARTUP_MODEL_CATALOG_REFRESH`/`PI_SKIP_STARTUP_MODEL_CATALOG_REFRESH`) can also be set directly.
 * The switch skips only the automatic startup refresh; explicit requests still run.
 */
export function startupModelCatalogRefreshDisabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return brandEnvNames(SKIP_STARTUP_CATALOG_REFRESH_ENV).some((name) => isTruthyEnvFlag(env[name]));
}
