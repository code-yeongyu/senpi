#!/usr/bin/env node
// Catalog-tier companion of test/suite/regressions/8700-claude-code-promoted-model-support.test.ts
// (omo#8700). The regression test blocks on the Claude models senpi PROMOTES; this script reports
// every Anthropic catalog id the pinned Claude Code binary does not embed, and with
// --sdk-currency whether the @anthropic-ai/claude-agent-sdk pin has been out of date for too long.
// .github/workflows/model-catalog-refresh.yml runs both daily.
//
//   node scripts/check-claude-code-model-support.mjs                 # report catalog gaps, exit 0
//   node scripts/check-claude-code-model-support.mjs --strict        # exit 1 on any catalog gap
//   node scripts/check-claude-code-model-support.mjs --sdk-currency  # exit 1 when a newer SDK has been out for more than 28 days, or on a security advisory (network)

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const codingAgent = join(repoRoot, "packages", "coding-agent");
const args = new Set(process.argv.slice(2));

function pinnedSdkVersion() {
	const manifest = JSON.parse(readFileSync(join(codingAgent, "package.json"), "utf8"));
	return manifest.dependencies?.["@anthropic-ai/claude-agent-sdk"];
}

function bundledBinary() {
	const require = createRequire(join(codingAgent, "package.json"));
	const ext = process.platform === "win32" ? ".exe" : "";
	const names =
		process.platform === "linux"
			? [`linux-${process.arch}`, `linux-${process.arch}-musl`]
			: [`${process.platform}-${process.arch}`];
	for (const name of names) {
		try {
			const path = require.resolve(`@anthropic-ai/claude-agent-sdk-${name}/claude${ext}`);
			if (existsSync(path)) return path;
		} catch {
			// not installed for this libc/platform; try the next spelling
		}
	}
	return undefined;
}

const DIGIT = /[0-9]/;
const ALPHANUMERIC = /[A-Za-z0-9]/;

/**
 * Whether `binary` names `id` itself, not only a longer id that starts with it. The build stores its strings
 * back to back without a separator, so the neighbouring text says nothing; only a digit, or `-`, `.` or `@`
 * followed by more of a name, continues an id.
 */
function namesId(binary, id) {
	const charAt = (index) => (index < binary.length ? String.fromCharCode(binary[index]) : "");
	const needle = Buffer.from(id);
	for (let at = binary.indexOf(needle); at !== -1; at = binary.indexOf(needle, at + 1)) {
		const next = charAt(at + needle.length);
		const continues = DIGIT.test(next) || (/[-.@]/.test(next) && ALPHANUMERIC.test(charAt(at + needle.length + 1)));
		if (!continues) return true;
	}
	return false;
}

/** Claude Code spells a dated snapshot `<id>@<date>` (its Vertex name) where the catalog has `<id>-<date>`. */
function knowsModel(binary, id) {
	return namesId(binary, id) || (/-\d{8}$/.test(id) && namesId(binary, id.replace(/-(\d{8})$/, "@$1")));
}

// Catalog row keys carry a `chat:` type prefix (classifier/image rows share the
// file); the bare model id lives in the row's `id` field. Only chat rows count:
// a row is a chat row when its `type` is `chat`, or when its key carries the
// `chat:` prefix (rows without a `type` field). (senpi#6310: keying on the bare
// id filtered every row out, so `--strict` could never fail.)
export function catalogClaudeIds(catalog) {
	const rows = catalog["anthropic-messages"] ?? {};
	return Object.entries(rows)
		.filter(([key, row]) => row?.type === "chat" || key.startsWith("chat:"))
		.map(([key, row]) => (typeof row?.id === "string" ? row.id : key.replace(/^chat:/u, "")))
		.filter((id) => id.startsWith("claude-"));
}

function checkCatalog() {
	// Test hooks (used by scripts/check-claude-code-model-support.test.mjs only):
	// SENPI_CHECK_CATALOG_PATH points at a fixture catalog and
	// SENPI_CHECK_BINARY_PATH at a fixture binary; both default to the real
	// catalog / bundled Claude Code binary.
	const catalogPath =
		process.env.SENPI_CHECK_CATALOG_PATH ??
		join(repoRoot, "packages", "ai", "src", "providers", "data", "anthropic.json");
	const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
	const ids = catalogClaudeIds(catalog);
	if (ids.length === 0) {
		// A key-format change that yields no ids must fail loudly: with no ids
		// the check below would print "knows all 0 catalog Claude ids" and
		// pass, exactly the vacuous pass senpi#6310 fixed for the old filter.
		console.error(
			"check-claude-code-model-support: catalog yields 0 Claude ids; refusing to pass vacuously (check the catalog key format)",
		);
		return 1;
	}
	const binary = process.env.SENPI_CHECK_BINARY_PATH ?? bundledBinary();
	if (!binary) {
		console.error("check-claude-code-model-support: no bundled Claude Code binary; reinstall without --omit=optional");
		return 1;
	}
	const contents = readFileSync(binary);
	if (!namesId(contents, "claude-sonnet-4-5")) {
		console.error(`check-claude-code-model-support: cannot read ${binary} (control id missing); fix the scanner`);
		return 1;
	}
	const missing = ids.filter((id) => !knowsModel(contents, id));
	const sdk = pinnedSdkVersion();
	if (missing.length === 0) {
		console.log(`check-claude-code-model-support: Claude Code of @anthropic-ai/claude-agent-sdk ${sdk} knows all ${ids.length} catalog Claude ids.`);
		return 0;
	}
	console.log(
		`check-claude-code-model-support: Claude Code of @anthropic-ai/claude-agent-sdk ${sdk} does not know ${missing.length} catalog id(s): ${missing.join(", ")}.\n` +
			"anthropic-subscription requests to these ids 400 until the pin is bumped (or the id is not yet in any Claude Code release).",
	);
	return args.has("--strict") ? 1 : 0;
}

// The SDK publishes about five times a week, so "the pin is npm latest" was red on 80 of the 83 nights before
// 2026-12-22. The longest real gap in that time was 25 days.
const MAX_PIN_AGE_DAYS = 28;

/** How long a release newer than `pinned` has been out, from npm's `time` map; prereleases do not count. */
export function sdkPinStaleness(pinned, publishedAt, now) {
	const order = (version) => version.split(".").map(Number);
	const compare = (a, b) => {
		const [left, right] = [order(a), order(b)];
		return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
	};
	const releases = Object.keys(publishedAt).filter((version) => /^\d+\.\d+\.\d+$/.test(version)).sort(compare);
	if (!releases.includes(pinned)) throw new Error(`npm lists no release ${pinned}`);
	const next = releases.find((version) => compare(version, pinned) > 0);
	const days = next === undefined ? 0 : Math.floor((now - Date.parse(publishedAt[next])) / 86_400_000);
	return { latest: releases.at(-1), days, stale: days > MAX_PIN_AGE_DAYS };
}

/**
 * npm's security advisories for the pinned SDK and for the Claude Code it ships. Claude Code's own advisories are filed
 * under @anthropic-ai/claude-code, which is no dependency here, so the daily npm audit cannot see them.
 */
async function securityAdvisories(pinned) {
	const sdkEntry = createRequire(join(codingAgent, "package.json")).resolve("@anthropic-ai/claude-agent-sdk");
	const { claudeCodeVersion } = JSON.parse(readFileSync(join(dirname(sdkEntry), "package.json"), "utf8"));
	if (typeof claudeCodeVersion !== "string") throw new Error("the installed Agent SDK names no claudeCodeVersion");
	const registry = process.env.npm_config_registry ?? "https://registry.npmjs.org/";
	const response = await fetch(new URL("-/npm/v1/security/advisories/bulk", registry), {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			"@anthropic-ai/claude-agent-sdk": [pinned],
			"@anthropic-ai/claude-code": [claudeCodeVersion],
		}),
	});
	if (!response.ok) throw new Error(`npm answered ${response.status} for the security advisories`);
	return Object.entries(await response.json()).flatMap(([name, advisories]) =>
		advisories.map(({ severity, title, url }) => `${name}: ${severity}, ${title} (${url})`),
	);
}

async function checkSdkCurrency() {
	const pinned = pinnedSdkVersion();
	const publishedAt = JSON.parse(
		execFileSync("npm", ["view", "@anthropic-ai/claude-agent-sdk", "time", "--json"], {
			cwd: "/",
			encoding: "utf8",
			shell: process.platform === "win32",
		}),
	);
	const { latest, days, stale } = sdkPinStaleness(pinned, publishedAt, Date.now());
	const advisories = await securityAdvisories(pinned);
	const age = pinned === latest ? "" : `; a newer release has been out for ${days} days, limit ${MAX_PIN_AGE_DAYS}`;
	const state = `check-claude-code-model-support: @anthropic-ai/claude-agent-sdk is pinned at ${pinned}, latest published is ${latest}${age}.`;
	if (!stale && advisories.length === 0) {
		console.log(state);
		return 0;
	}
	const security = advisories.length === 0 ? "" : `\nSecurity advisories against this pin, which fail at any age:\n${advisories.join("\n")}`;
	console.error(
		`${state}${security}\nBump the pin (and its 8 platform optionalDependencies) so new Claude models are usable on anthropic-subscription.`,
	);
	return 1;
}

// Only run the CLI when this file is the entry point, so tests can import
// catalogClaudeIds without executing a check.
const invokedAsMain =
	process.argv[1] !== undefined && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (invokedAsMain) {
	process.exitCode = args.has("--sdk-currency") ? await checkSdkCurrency() : checkCatalog();
}
