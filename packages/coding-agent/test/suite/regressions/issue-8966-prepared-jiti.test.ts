import { hash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { createJiti, type TransformOptions } from "jiti/static";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	jitiVersion,
	MAX_TRANSFORM_BYTES,
	prepareCodemodeImporter,
} from "../../../src/core/extensions/prepared-jiti.ts";

const source = "export const n: number = 1;";
const name = "@code-yeongyu/senpi-codemode";
const version = jitiVersion();
const key = `src/index.ts:${hash("sha256", source)}`;
const entries = { [key]: "prepared", [`../user/${key}`]: "foreign" };
let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "senpi-jiti-"));
	await mkdir(join(root, "src"));
});

afterEach(async () => {
	await rm(root, { force: true, recursive: true });
});

const manifest = () => join(root, "package.json");

async function writeArchive(archive: Buffer, packageName = name) {
	await writeFile(join(root, "jiti-transforms.br"), archive);
	await writeFile(manifest(), JSON.stringify({ name: packageName, senpiJitiSha256: hash("sha256", archive) }));
}

async function stage(value: unknown = { version, entries }) {
	await writeArchive(brotliCompressSync(JSON.stringify(value)));
}

function input(): TransformOptions {
	return {
		filename: join(root, "src", "index.ts"),
		source,
		babel: {},
		interopDefault: true,
		ts: true,
		async: true,
		jsx: false,
	};
}

function importer() {
	const transform = vi.fn((_options: TransformOptions) => ({ code: "original" }));
	const jiti = createJiti(import.meta.url, { fsCache: join(root, "cache"), moduleCache: false, transform });
	return { jiti, transform };
}

// #8966: only a matching packaged transform may bypass the compiler.
it("matches the exact bundled source and Jiti options only", async () => {
	await stage();
	const { jiti, transform } = importer();
	await prepareCodemodeImporter(jiti, manifest);
	expect(jiti.options.transform?.(input())).toEqual({ code: "prepared" });
	expect(transform).not.toHaveBeenCalled();
	for (const change of [
		{ source: source.replace("1", "2") },
		{ filename: join(root, "src", "other.ts") },
		{ filename: join(root, "..", "user", "src", "index.ts") },
		{ async: false },
		{ interopDefault: false },
		{ jsx: true },
		{ ts: false },
		{ babel: { sourceMaps: "inline" } },
		{ retainLines: true },
	]) {
		const options = { ...input(), ...change };
		expect(jiti.options.transform?.(options)).toEqual({ code: "original" });
		expect(transform).toHaveBeenLastCalledWith(options);
	}
	expect(transform).toHaveBeenCalledTimes(9);
});

it("keeps the compiler when data is missing, damaged, malformed or for another Jiti version", async () => {
	async function check() {
		const { jiti, transform } = importer();
		await prepareCodemodeImporter(jiti, manifest);
		expect(jiti.options.transform).toBe(transform);
	}
	await check();
	await writeFile(manifest(), JSON.stringify({ name }));
	await check();
	await stage();
	await rm(join(root, "jiti-transforms.br"));
	await check();
	await stage();
	await writeFile(join(root, "jiti-transforms.br"), brotliCompressSync(JSON.stringify({ version, entries: {} })));
	await check();
	await stage({ version, entries: null });
	await check();
	await stage({ version: "other", entries });
	await check();
	await writeArchive(brotliCompressSync(JSON.stringify({ version, entries })), "user-extension");
	await check();
	await writeArchive(Buffer.from("invalid brotli"));
	await check();
	await writeArchive(brotliCompressSync("invalid json"));
	await check();
	await stage({ version, entries, extra: " ".repeat(MAX_TRANSFORM_BYTES) });
	await check();
});

it("forwards a malformed entry to the compiler with the original options", async () => {
	await stage({ version, entries: { [key]: { code: "wrong format" } } });
	const { jiti, transform } = importer();
	await prepareCodemodeImporter(jiti, manifest);
	const options = input();
	expect(jiti.options.transform?.(options)).toEqual({ code: "original" });
	expect(transform).toHaveBeenCalledTimes(1);
	expect(transform).toHaveBeenCalledWith(options);
});

it("respects cache opt-outs and explicit rebuilds", async () => {
	const resolvePackage = vi.fn(manifest);
	for (const options of [{ fsCache: false }, { rebuildFsCache: true }]) {
		const { jiti, transform } = importer();
		Object.assign(jiti.options, options);
		await prepareCodemodeImporter(jiti, resolvePackage);
		expect(jiti.options.transform).toBe(transform);
	}
	expect(resolvePackage).not.toHaveBeenCalled();
});

it("does not mask compiler failures on a cache miss", async () => {
	await stage();
	const { jiti, transform } = importer();
	transform.mockImplementation(() => {
		throw new SyntaxError("invalid source");
	});
	await prepareCodemodeImporter(jiti, manifest);
	expect(() => jiti.options.transform?.({ ...input(), source: "export {" })).toThrow("invalid source");
});
