#!/usr/bin/env node

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { independentlyPublishedPackages, registryPackageNames } from "./registry-packages.mjs";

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
		gitCommit: value("--git-commit") ?? process.env.NPM_PUBLISH_GIT_COMMIT,
		registry: value("--registry") ?? process.env.NPM_REGISTRY ?? DEFAULT_REGISTRY,
		deadlineMs: asPositiveInteger(value("--deadline-ms") ?? process.env.NPM_PUBLISH_READBACK_DEADLINE_MS, DEFAULT_DEADLINE_MS, "deadline-ms"),
		pollIntervalMs: asPositiveInteger(value("--poll-interval-ms") ?? process.env.NPM_PUBLISH_READBACK_POLL_INTERVAL_MS, DEFAULT_POLL_INTERVAL_MS, "poll-interval-ms"),
		packages: (value("--packages") ?? process.env.NPM_PUBLISH_PACKAGES ?? [...registryPackageNames.values()].join(","))
			.split(",")
			.map((name) => name.trim())
			.filter(Boolean),
	};
}

// Give each GET and HEAD a fresh cache key, including the first poll of a retried job.
export function fetchReadback(fetchImpl, url, method = "GET") {
	const fresh = new URL(url);
	fresh.searchParams.set("_senpi_readback", randomUUID());
	return fetchImpl(fresh.href, {
		method, cache: "no-store", headers: { accept: "application/json", "cache-control": "no-cache" },
		signal: AbortSignal.timeout(10_000),
	});
}

async function readJson(fetchImpl, url) {
	const response = await fetchReadback(fetchImpl, url);
	if (!response.ok) return { ok: false, status: response.status };
	return { ok: true, status: response.status, body: await response.json() };
}

export async function fileStatus(fetchImpl, url) {
	if (typeof url !== "string") return "unnamed";
	const response = await fetchReadback(fetchImpl, url, "HEAD");
	return response.status;
}

/**
 * The commit a published version's SLSA provenance names as its source, or null while npm serves no provenance yet.
 * senpi#9326: a publish-only run dispatched on main attested main's head, not the release tag; the readback refuses that.
 */
async function provenanceGitCommit(fetchImpl, registry, packageName, version) {
	const base = registry.replace(/\/+$/, "");
	const url = `${base}/-/npm/v1/attestations/${encodeURIComponent(`${packageName}@${version}`)}`;
	const result = await readJson(fetchImpl, url);
	if (!result.ok) return null;
	for (const attestation of result.body?.attestations ?? []) {
		if (!String(attestation.predicateType ?? "").startsWith("https://slsa.dev/provenance/")) continue;
		const payload = attestation.bundle?.dsseEnvelope?.payload;
		if (typeof payload !== "string") continue;
		const { predicate } = JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
		return predicate?.buildDefinition?.resolvedDependencies?.[0]?.digest?.gitCommit ?? predicate?.materials?.[0]?.digest?.sha1 ?? null;
	}
	return null;
}

export async function verifyNpmPublish({
	packages,
	version,
	tag = "latest",
	gitCommit,
	integrities,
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
	if (integrities !== undefined) {
		for (const name of packages) {
			if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrities?.[name] ?? "")) throw new Error(`Missing or invalid packed integrity for ${name}`);
		}
		if (Object.keys(integrities).length !== packages.length) throw new Error("Unexpected package in packed integrities");
	}
	const started = now();
	const base = registry.replace(/\/+$/, "");
	async function inspect(name) {
		const url = `${base}/${encodeURIComponent(name)}/`;
		try {
			const entry = await readJson(fetchImpl, url + encodeURIComponent(version));
			const dist = entry.body?.dist;
			if (integrities) log(`${name}@${version}: npm ${dist?.integrity ?? "unavailable"}, packed ${integrities[name]}`);
			if (!entry.ok || entry.status !== 200) return { pending: `${name} (version HTTP ${entry.status})` };
			if (integrities) {
				if (!dist?.integrity) return { pending: `${name} (integrity unavailable)` };
				if (dist.integrity !== integrities[name]) return { mismatch: name };
			}
			const tags = await readJson(fetchImpl, url);
			const current = tags.body?.["dist-tags"]?.[tag];
			if (current !== version) return { pending: `${name} (${tag}=${current ?? "unavailable"})` };
			const status = await fileStatus(fetchImpl, dist?.tarball);
			if (status !== 200) return { pending: `${name} (listed, tarball HTTP ${status})` };
			if (gitCommit) {
				const attested = await provenanceGitCommit(fetchImpl, registry, name, version);
				if (attested === null) return { pending: `${name} (no provenance yet)` };
				if (attested !== gitCommit) return { pending: `${name}@${version} provenance names commit ${attested}, not the release tag's ${gitCommit}` };
			}
			return {};
		} catch (error) {
			return { pending: `${name} (registry read failed: ${error.message})` };
		}
	}
	for (let attempt = 1; ; attempt++) {
		const results = await Promise.all(packages.map(inspect));
		const mismatches = results.map(result => result.mismatch).filter(Boolean);
		if (mismatches.length) throw new Error(`npm integrity mismatch: ${mismatches.join(", ")}`);
		const lastPending = results.map(result => result.pending).filter(Boolean);
		if (lastPending.length === 0) {
			log(`npm registry readback verified ${packages.length} package(s) at ${version} (${tag}) after ${attempt} poll(s)`);
			return { attempts: attempt, version, tag, packages: [...packages] };
		}
		const elapsed = now() - started;
		if (elapsed >= deadlineMs) {
			throw new Error(`npm registry readback deadline expired after ${elapsed}ms; pending: ${lastPending.join("; ")}. Re-run failed jobs safely to resume readback without publishing.`);
		}
		log(`npm registry readback pending (poll ${attempt}, ${elapsed}ms): ${lastPending.join("; ")}`);
		await sleepImpl(Math.min(pollIntervalMs, Math.max(0, deadlineMs - elapsed)));
	}
}

async function main() {
	const argv = process.argv.slice(2);
	const input = parseArgs(argv);
	if (argv.includes("--require-integrity")) {
		input.integrities = JSON.parse(process.env.NPM_PUBLISH_INTEGRITIES || "{}");
		// A shell version need not have every target; the upload job has checked which ones this one has.
		input.packages = argv.includes("--shell")
			? [...independentlyPublishedPackages].filter((name) => name in input.integrities)
			: [...registryPackageNames.values()];
		if (input.packages.length === 0) throw new Error("NPM_PUBLISH_INTEGRITIES names no package to read back");
		if (!input.gitCommit) throw new Error("The hosted readback requires a provenance commit");
	}
	await verifyNpmPublish(input);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	main().catch((error) => {
		console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
		process.exitCode = 1;
	});
}
