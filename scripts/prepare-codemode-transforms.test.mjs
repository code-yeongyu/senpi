#!/usr/bin/env node

import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { pathToFileURL } from "node:url";
import { brotliDecompressSync } from "node:zlib";
import { createJiti } from "../packages/coding-agent/src/core/extensions/jiti-static-loader.ts";
import { jitiVersion, prepareCodemodeImporter } from "../packages/coding-agent/src/core/extensions/prepared-jiti.ts";
import { prepareCodemodeTransforms } from "./prepare-codemode-transforms.mjs";

it("prepares relocatable Jiti output without evaluating the extension or caching its factory (#8966)", async () => {
	const temp = mkdtempSync(join(tmpdir(), "senpi-pack-transforms-"));
	try {
		const staging = join(temp, "staging");
		const installed = join(temp, "installed");
		const src = join(staging, "src");
		mkdirSync(src, { recursive: true });
		writeFileSync(join(src, "index.ts"), [
			'import { host } from "virtual-host";',
			'import { here } from "./location.ts";',
			'import { n } from "./number.ts";',
			'export default () => ({ host, here, n });',
		].join("\n"));
		writeFileSync(join(src, "location.ts"), "export const here = import.meta.url;");
		writeFileSync(join(src, "number.ts"), "export const n: number = 41;");
		const manifest = { name: "@code-yeongyu/senpi-codemode", files: ["src"] };
		prepareCodemodeTransforms(staging, manifest);
		writeFileSync(join(staging, "package.json"), JSON.stringify(manifest));
		renameSync(staging, installed);

		const data = readFileSync(join(installed, "jiti-transforms.br"));
		assert.equal(hash("sha256", data), manifest.senpiJitiSha256);
		assert.deepEqual(manifest.files, ["src", "jiti-transforms.br"]);
		const archive = JSON.parse(brotliDecompressSync(data).toString());
		assert.equal(archive.version, jitiVersion());
		assert.equal(Object.keys(archive.entries).length, 2);
		assert.equal(JSON.stringify(archive).includes(staging), false);

		const host = {};
		const file = (name) => join(installed, "src", name);
		const transform = createJiti(import.meta.url, { fsCache: false }).options.transform;
		const compiled = [];
		const jiti = createJiti(import.meta.url, {
			moduleCache: false,
			tryNative: false,
			fsCache: join(temp, "jiti"),
			virtualModules: { "virtual-host": { host } },
			transform(options) {
				compiled.push(options.filename);
				return transform(options);
			},
		});
		await prepareCodemodeImporter(jiti, () => join(installed, "package.json"));
		const load = () => jiti.import(file("index.ts"), { default: true });
		const first = await load();
		assert.equal(first().host, host);
		assert.equal(first().here, pathToFileURL(file("location.ts")).href);
		assert.equal(first().n, 41);
		assert.deepEqual(compiled, [file("location.ts")]);

		writeFileSync(file("number.ts"), "export const n: number = 42;");
		const second = await load();
		assert.notEqual(second, first);
		assert.equal(second().n, 42);
		assert.equal(first().n, 41);
		assert.deepEqual(compiled, [file("location.ts"), file("number.ts")]);
		rmSync(file("number.ts"));
		await assert.rejects(load, /number\.ts/);
	} finally {
		rmSync(temp, { recursive: true, force: true });
	}
});
