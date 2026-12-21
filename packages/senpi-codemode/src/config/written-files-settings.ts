import type { Static } from "typebox";
import { Type } from "typebox";

type Environment = Readonly<Record<string, string | undefined>>;

export const WRITTEN_FILES_SCAN_ENV = "SENPI_CODEMODE_WRITTEN_FILES_SCAN";

export const writtenFilesSettingsSchema = Type.Object(
	{
		scan: Type.Optional(Type.Boolean()),
		timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
		pathLimit: Type.Optional(Type.Integer({ minimum: 1 })),
		exclude: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
	},
	{ additionalProperties: false },
);

export type CodemodeWrittenFilesSettings = Static<typeof writtenFilesSettingsSchema>;

export interface ResolvedWrittenFilesSettings {
	readonly scan: boolean;
	readonly timeoutMs?: number;
	readonly pathLimit?: number;
	readonly exclude: readonly string[];
}

export function normalizeExcludedSubtrees(raw: readonly string[] | undefined): readonly string[] {
	if (raw === undefined || raw.length === 0) return [];
	const normalized: string[] = [];
	const seen = new Set<string>();
	for (const entry of raw) {
		const posix = entry
			.trim()
			.replaceAll("\\", "/")
			.replace(/^(?:\.\/)+/u, "")
			.replace(/^\/+|\/+$/gu, "");
		if (
			posix === "" ||
			posix.includes(":") ||
			posix.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
		) {
			continue;
		}
		if (!seen.has(posix)) {
			seen.add(posix);
			normalized.push(posix);
		}
	}
	return normalized;
}

function parseScanEnvFlag(raw: string | undefined): boolean | undefined {
	if (raw === undefined) return undefined;
	const normalized = raw.trim().toLowerCase();
	if (normalized === "0" || normalized === "false" || normalized === "off") return false;
	if (normalized === "1" || normalized === "true" || normalized === "on") return true;
	return undefined;
}

export function resolveWrittenFilesSettings(
	settings: { readonly writtenFiles?: CodemodeWrittenFilesSettings },
	env: Environment = process.env,
): ResolvedWrittenFilesSettings {
	const config = settings.writtenFiles;
	const fromEnv = parseScanEnvFlag(env[WRITTEN_FILES_SCAN_ENV]);
	return {
		scan: fromEnv ?? config?.scan ?? true,
		...(config?.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
		...(config?.pathLimit === undefined ? {} : { pathLimit: config.pathLimit }),
		exclude: normalizeExcludedSubtrees(config?.exclude),
	};
}
