import { hash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, relative, sep } from "node:path";
import { debuglog, isDeepStrictEqual, promisify } from "node:util";
import { brotliDecompress } from "node:zlib";
import type { Jiti } from "jiti";

export const JITI_ARCHIVE = "jiti-transforms.br";
export const MAX_TRANSFORM_BYTES = 4 * 1024 * 1024;

export function defaultTransformFlags() {
	return { babel: {}, interopDefault: true, ts: true, async: true, jsx: false };
}

/** Both the packer and Jiti key the exact input text, including edits made after installation. */
export function transformKey(root: string, filename: string, source: string): string {
	const path = relative(root, filename).split(sep).join("/");
	return `${path}:${hash("sha256", source)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function jitiVersion(): string {
	const compiler: unknown = createRequire(import.meta.url)("jiti/package.json");
	if (!isRecord(compiler) || typeof compiler.version !== "string") throw new Error("Missing Jiti compiler version");
	return compiler.version;
}

async function readArchive(resolvePackage: () => string) {
	const manifestPath = resolvePackage();
	const root = dirname(manifestPath);
	const manifest: unknown = JSON.parse(await readFile(manifestPath, "utf8"));
	if (
		!isRecord(manifest) ||
		manifest.name !== "@code-yeongyu/senpi-codemode" ||
		typeof manifest.senpiJitiSha256 !== "string"
	)
		return undefined;
	const data = await readFile(join(root, JITI_ARCHIVE));
	if (hash("sha256", data) !== manifest.senpiJitiSha256) return undefined;
	const json = await promisify(brotliDecompress)(data, { maxOutputLength: MAX_TRANSFORM_BYTES });
	const archive: unknown = JSON.parse(json.toString("utf8"));
	if (!isRecord(archive) || archive.version !== jitiVersion() || !isRecord(archive.entries)) return undefined;
	return { root, entries: archive.entries };
}

/**
 * Only the snapshot preparation child holds the archive. Jiti still reads the source, owns
 * cache invalidation and evaluates the modules with the host's virtual imports. An absent
 * or invalid optional archive is a cache miss. Source and compiler errors still propagate.
 */
export async function prepareCodemodeImporter(jiti: Jiti, resolvePackage: () => string): Promise<void> {
	const { transform, fsCache, rebuildFsCache } = jiti.options;
	if (!transform || !fsCache || rebuildFsCache) return;
	const archive = await readArchive(resolvePackage).catch((error: unknown) => {
		debuglog("senpi")("Codemode transform cache unavailable: %s", error);
		return undefined;
	});
	if (!archive) return;
	const expected = defaultTransformFlags();
	jiti.options.transform = (options) => {
		const { source, filename, ...flags } = options;
		if (filename && isDeepStrictEqual(flags, expected)) {
			const key = transformKey(archive.root, filename, source);
			if (key.startsWith("src/") && Object.hasOwn(archive.entries, key)) {
				const code = archive.entries[key];
				if (typeof code === "string") return { code };
			}
		}
		return transform(options);
	};
}
