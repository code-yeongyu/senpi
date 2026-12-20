#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import { registryPackageNames } from "./registry-packages.mjs";

const DEFAULT_REGISTRY = "https://registry.npmjs.org";
const DEFAULT_DEADLINE_MS = 20 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 10 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const asPositiveInteger = (value, fallback, name) => {
	const parsed = Number(value ?? fallback);
	if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${name} must be a non-negative number, got '${value}'`);
	return parsed;
};

function parseArgs(argv) {
	const value = (flag) => {
		const index = argv.indexOf(flag);
		return index === -1 ? undefined : argv[index + 1];
	};
	return {
		version: value("--version") ?? process.env.NPM_PUBLISH_VERSION,
		tag: value("--tag") ?? process.env.NPM_PUBLISH_TAG ?? "latest",
		registry: value("--registry") ?? process.env.NPM_REGISTRY ?? DEFAULT_REGISTRY,
		deadlineMs: asPositiveInteger(value("--deadline-ms") ?? process.env.NPM_PUBLISH_READBACK_DEADLINE_MS, DEFAULT_DEADLINE_MS, "deadline-ms"),
		pollIntervalMs: asPositiveInteger(value("--poll-interval-ms") ?? process.env.NPM_PUBLISH_READBACK_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS, "poll-interval-ms"),
		packages: (value("--packages") ?? process.env.NPM_PUBLISH_PACKAGES ?? [...registryPackageNames.values()].join(","))
			.split(",")
			.map((name) => name.trim())
			.filter(Boolean),
	};
}

function metadataUrl(registry, packageName, suffix, attempt) {
	const base = registry.replace(/\/+$/, "");
	return `${base}/${encodeURIComponent(packageName)}/${suffix}?_senpi_readback=${Date.now()}-${attempt}`;
}

async function readJson(fetchImpl, url) {
	const response = await fetchImpl(url, { cache: "no-store", headers: { accept: "application/json" } });
	if (!response.ok) return { ok: false, status: response.status };
	try {
		return { ok: true, status: response.status, body: await response.json() };
	} catch {
		return { ok: false, status: response.status, invalidJson: true };
	}
}

export async function verifyNpmPublish({
	packages,
	version,
	tag = "latest",
	registry = DEFAULT_REGISTRY,
	deadlineMs = DEFAULT_DEADLINE_MS,
	pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
	fetchImpl = fetch,
	now = () => Date.now(),
	sleepImpl = sleep,
	log = console.log,
}) {
	if (!version) throw new Error("a version is required (--version or NPM_PUBLISH_VERSION)");
	if (!tag) throw new Error("a dist-tag is required (--tag or NPM_PUBLISH_TAG)");
	if (!Array.isArray(packages) || packages.length === 0) throw new Error("at least one package is required");
	const started = now();
	let attempt = 0;
	let lastPending = [];
	while (true) {
		attempt += 1;
		lastPending = [];
		for (const packageName of packages) {
			const versionResult = await readJson(fetchImpl, metadataUrl(registry, packageName, encodeURIComponent(version), attempt));
			const tagsResult = await readJson(fetchImpl, metadataUrl(registry, packageName, "", attempt));
			const served = versionResult.ok && versionResult.status === 200;
			const latest = tagsResult.ok && tagsResult.body?.["dist-tags"]?.[tag] === version;
			if (!served || !latest) {
				lastPending.push(`${packageName} (version HTTP ${versionResult.status ?? "error"}, ${tag}=${tagsResult.body?.["dist-tags"]?.[tag] ?? "unavailable"})`);
			}
		}
		if (lastPending.length === 0) {
			log(`npm registry readback verified ${packages.length} package(s) at ${version} (${tag}) after ${attempt} poll(s)`);
			return { attempts: attempt, version, tag, packages: [...packages] };
		}
		const elapsed = now() - started;
		if (elapsed >= deadlineMs) {
			throw new Error(`npm registry readback deadline expired after ${elapsed}ms; pending: ${lastPending.join("; ")}`);
		}
		log(`npm registry readback pending (poll ${attempt}, ${elapsed}ms): ${lastPending.join("; ")}`);
		await sleepImpl(Math.min(pollIntervalMs, Math.max(0, deadlineMs - elapsed)));
	}
}

async function main() {
	const input = parseArgs(process.argv.slice(2));
	await verifyNpmPublish(input);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	main().catch((error) => {
		console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
