#!/usr/bin/env node

import { hash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { brotliCompressSync, constants } from "node:zlib";
import { createJiti } from "../packages/coding-agent/src/core/extensions/jiti-static-loader.ts";
import {
	defaultTransformFlags,
	JITI_ARCHIVE,
	jitiVersion,
	MAX_TRANSFORM_BYTES,
	transformKey,
} from "../packages/coding-agent/src/core/extensions/prepared-jiti.ts";

// Use the engine's pinned compiler even under an isolated workspace install. Transform source
// without evaluating the extension or resolving any of its dependencies in the publish process.
export function prepareCodemodeTransforms(directory, manifest) {
	const version = jitiVersion();
	const { transform } = createJiti(import.meta.url, { fsCache: false }).options;
	const entries = {};
	const src = join(directory, "src");
	const files = readdirSync(src, { recursive: true }).filter((file) => file.endsWith(".ts") && !file.endsWith(".d.ts"));
	for (const file of files.sort()) {
		const filename = join(src, file);
		const source = readFileSync(filename, "utf8");
		const compile = (path) => {
			const result = transform({ ...defaultTransformFlags(), filename: path, source });
			if (result.error) throw result.error;
			return result.code;
		};
		const code = compile(filename);
		// Jiti can inline the absolute module URL. Leave such files to the compiler at
		// their final location, including after a runtime snapshot moves the package.
		if (code !== compile(join(directory, "relocated", "src", file))) continue;
		entries[transformKey(directory, filename, source)] = code;
	}
	const json = Buffer.from(JSON.stringify({ version, entries }));
	if (json.length > MAX_TRANSFORM_BYTES) throw new Error("Codemode transforms exceed the loader's decompression limit");
	const archive = brotliCompressSync(json, { params: { [constants.BROTLI_PARAM_QUALITY]: 7 } });
	writeFileSync(join(directory, JITI_ARCHIVE), archive);
	manifest.files.push(JITI_ARCHIVE);
	manifest.senpiJitiSha256 = hash("sha256", archive);
}
