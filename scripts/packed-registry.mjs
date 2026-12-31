#!/usr/bin/env node

// Runs an installer that gets every package of the senpi scope from one directory of tarballs, never from npm:
//   node scripts/packed-registry.mjs <packed> <installer> <arguments...>
// bun ignores `overrides` for a dependency like `npm:@code-yeongyu/senpi-ai@1.2.3`, which is how senpi names its own
// packages. It asked npm for them: it failed while that version was not published, and installed npm's copy once it was.
// Here it asks a registry on this machine that holds the tarballs and nothing else.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { basename, dirname, join } from "node:path";
import { isMainScript } from "./shell-pin.mjs";

const SCOPE = "@code-yeongyu";

/** What a registry answers about the packages in `packed`, by name, and their tarballs, by file name. */
export function readPacked(packed) {
	const packages = new Map();
	const tarballs = new Map();
	for (const entry of readdirSync(packed, { recursive: true })) {
		if (!entry.endsWith(".tgz")) continue;
		const path = join(packed, entry);
		const file = basename(path);
		const bytes = readFileSync(path);
		// tar reads `C:\...` as a remote host, so it gets a bare name.
		const manifest = JSON.parse(execFileSync("tar", ["-xzOf", file, "package/package.json"], { cwd: dirname(path), encoding: "utf8" }));
		const dist = { file, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` };
		packages.set(manifest.name, { ...packages.get(manifest.name), [manifest.version]: { ...manifest, dist } });
		tarballs.set(file, bytes);
	}
	return { packages, tarballs };
}

function answer({ packages, tarballs }, url, origin) {
	const path = decodeURIComponent(new URL(url, origin).pathname).slice(1);
	if (path.startsWith("-/")) return tarballs.get(path.slice(2));
	const versions = packages.get(path);
	if (!versions) return undefined;
	const served = Object.fromEntries(
		Object.entries(versions).map(([version, { dist, ...manifest }]) => [
			version,
			{ ...manifest, dist: { integrity: dist.integrity, tarball: `${origin}/-/${dist.file}` } },
		]),
	);
	return JSON.stringify({ name: path, versions: served, "dist-tags": { latest: Object.keys(versions).at(-1) } });
}

/** Run `command` in the current directory with the scope's registry set to `packed`; resolves to its exit code. */
export async function installFromPacked(packed, [command, ...args]) {
	const content = readPacked(packed);
	const server = createServer((request, response) => {
		const body = answer(content, request.url, `http://${request.headers.host}`);
		if (body === undefined) console.error(`packed-registry: ${request.url} is not among the packed files`);
		response.writeHead(body === undefined ? 404 : 200).end(body);
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	writeFileSync("bunfig.toml", `[install.scopes]\n"${SCOPE}" = "http://127.0.0.1:${server.address().port}/"\n`);
	try {
		return await new Promise((resolve, reject) => {
			spawn(command, args, { stdio: "inherit", shell: process.platform === "win32" }).on("error", reject).on("exit", resolve);
		});
	} finally {
		server.closeAllConnections();
		server.close();
	}
}

if (isMainScript(import.meta.url)) {
	const [packed, ...command] = process.argv.slice(2);
	if (command.length === 0) throw new Error("usage: node scripts/packed-registry.mjs <packed> <installer> <arguments...>");
	process.exitCode = (await installFromPacked(packed, command)) ?? 1;
}
