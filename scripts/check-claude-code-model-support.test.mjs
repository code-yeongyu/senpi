import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { catalogClaudeIds, sdkPinStaleness } from "./check-claude-code-model-support.mjs";

const root = join(import.meta.dirname, "..");
const script = join(root, "scripts", "check-claude-code-model-support.mjs");

function fixtureCatalog() {
	return {
		"anthropic-messages": {
			"chat:claude-sonnet-4-5": { id: "claude-sonnet-4-5", type: "chat" },
			"chat:claude-fable-9-9": { id: "claude-fable-9-9", type: "chat" },
			// Same id on a non-chat row must not count twice (or at all, here).
			"image:claude-fable-9-9": { id: "claude-fable-9-9", type: "image" },
			// No `id` field: fall back to the key with the `chat:` prefix stripped.
			"chat:claude-haiku-9-9": { type: "chat" },
		},
	};
}

function runStrict(catalogPath, binaryPath) {
	return spawnSync(process.execPath, [script, "--strict"], {
		encoding: "utf8",
		env: {
			...process.env,
			SENPI_CHECK_CATALOG_PATH: catalogPath,
			SENPI_CHECK_BINARY_PATH: binaryPath,
		},
	});
}

describe("catalogClaudeIds (senpi#6310)", () => {
	it("reads bare ids from chat rows, ignoring non-chat rows", () => {
		assert.deepEqual(catalogClaudeIds(fixtureCatalog()), ["claude-sonnet-4-5", "claude-fable-9-9", "claude-haiku-9-9"]);
	});

	it("yields a non-zero count for the real catalog", () => {
		const real = JSON.parse(
			readFileSync(join(root, "packages", "ai", "src", "providers", "data", "anthropic.json"), "utf8"),
		);
		const ids = catalogClaudeIds(real);
		assert.ok(ids.length > 0, "the real catalog must yield a non-zero id count");
		assert.ok(ids.includes("claude-sonnet-4-6"), "a known catalog id must be among the catalog ids");
		assert.equal(new Set(ids).size, ids.length, "catalog ids must be unique");
		assert.ok(ids.every((id) => id.startsWith("claude-")), "every catalog id must be a bare claude- id");
	});
});

describe("--strict with a fixture binary (senpi#6310)", () => {
	it("exits 1 naming the catalog id absent from the fixture binary", () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-6310-"));
		try {
			const catalogPath = join(dir, "anthropic.json");
			writeFileSync(catalogPath, JSON.stringify(fixtureCatalog()));
			const binaryPath = join(dir, "claude");
			// Control id present; claude-fable-9-9 and claude-haiku-9-9 absent.
			writeFileSync(binaryPath, "binary blob claude-sonnet-4-5 padding");
			const run = runStrict(catalogPath, binaryPath);
			assert.equal(run.status, 1, `expected exit 1, got ${run.status}: ${run.stdout}${run.stderr}`);
			assert.match(run.stdout, /claude-fable-9-9/u);
			assert.match(run.stdout, /claude-haiku-9-9/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("exits 0 when the fixture binary knows every catalog id", () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-6310-"));
		try {
			const catalogPath = join(dir, "anthropic.json");
			writeFileSync(catalogPath, JSON.stringify(fixtureCatalog()));
			const binaryPath = join(dir, "claude");
			writeFileSync(binaryPath, "binary blob claude-sonnet-4-5 claude-fable-9-9 claude-haiku-9-9 padding");
			const run = runStrict(catalogPath, binaryPath);
			assert.equal(run.status, 0, `expected exit 0, got ${run.status}: ${run.stdout}${run.stderr}`);
			assert.match(run.stdout, /knows all 3 catalog Claude ids/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("exits 1 naming the empty catalog when no Claude ids are found (senpi#6586)", () => {
		// A key-format change that yields zero ids must fail loudly: without
		// this guard the check printed "knows all 0 catalog Claude ids" and
		// passed vacuously, the same shape senpi#6310 fixed for the old filter.
		const dir = mkdtempSync(join(tmpdir(), "senpi-6310-"));
		try {
			const catalogPath = join(dir, "anthropic.json");
			writeFileSync(catalogPath, JSON.stringify({ "anthropic-messages": {} }));
			const binaryPath = join(dir, "claude");
			// Binary contains the control id, so only the empty catalog can fail it.
			writeFileSync(binaryPath, "binary blob claude-sonnet-4-5 padding");
			const strict = runStrict(catalogPath, binaryPath);
			assert.equal(strict.status, 1, `expected exit 1, got ${strict.status}: ${strict.stdout}${strict.stderr}`);
			assert.match(strict.stderr, /catalog yields 0 Claude ids/u);
			// The refusal is not --strict-gated: report mode must fail too.
			const report = spawnSync(process.execPath, [script], {
				encoding: "utf8",
				env: {
					...process.env,
					SENPI_CHECK_CATALOG_PATH: catalogPath,
					SENPI_CHECK_BINARY_PATH: binaryPath,
				},
			});
			assert.equal(report.status, 1, `expected exit 1, got ${report.status}: ${report.stdout}${report.stderr}`);
			assert.match(report.stderr, /catalog yields 0 Claude ids/u);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("--strict against the string table of a real Claude Code build (omo#17694)", () => {
	function strictRun(ids, binary) {
		const dir = mkdtempSync(join(tmpdir(), "senpi-17694-"));
		try {
			const catalogPath = join(dir, "anthropic.json");
			const rows = Object.fromEntries(ids.map((id) => [`chat:${id}`, { id, type: "chat" }]));
			writeFileSync(catalogPath, JSON.stringify({ "anthropic-messages": rows }));
			const binaryPath = join(dir, "claude");
			writeFileSync(binaryPath, binary);
			return runStrict(catalogPath, binaryPath);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// Both excerpts are from Claude Code 2.1.355, whose strings are stored back to back without a separator.
	it("finds an id glued to its neighbours, and a dated id in its Vertex spelling", () => {
		const table =
			"sdk-pyclaude-haiku-5-5claude-sonnet-5-5AZURE_POD claude-sonnet-4-5 v2:0claude-haiku-4-5@20251001us.anthropic";
		const run = strictRun(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-haiku-4-5-20251001"], table);
		assert.equal(run.status, 0, run.stdout + run.stderr);
	});

	it("does not take a longer id for the one that is missing", () => {
		const table = "claude-sonnet-4-5 claude-opus-6-1us.anthropic claude-opus-70 claude-haiku-4-5@20251001us";
		const missing = ["claude-opus-6", "claude-opus-7", "claude-haiku-4-5-20260101"];
		const run = strictRun(missing, table);
		assert.equal(run.status, 1);
		for (const id of missing) assert.match(run.stdout, new RegExp(`${id}\\b`, "u"));
	});
});

describe("sdkPinStaleness (omo#8700)", () => {
	const published = {
		created: "2026-01-01T00:00:00Z",
		"0.3.9": "2026-10-01T00:00:00Z",
		"0.3.10": "2026-10-05T00:00:00Z",
		"0.3.11-beta.1": "2026-10-02T00:00:00Z",
		"0.3.12": "2026-10-20T00:00:00Z",
	};
	const at = (day) => Date.parse(`2026-${day}T00:00:00Z`);

	it("counts from the first newer release, not from the latest", () => {
		assert.deepEqual(sdkPinStaleness("0.3.9", published, at("11-02")), { latest: "0.3.12", days: 28, stale: false });
		assert.deepEqual(sdkPinStaleness("0.3.9", published, at("11-03")), { latest: "0.3.12", days: 29, stale: true });
	});

	it("is current on the newest release, however old it is", () => {
		assert.deepEqual(sdkPinStaleness("0.3.12", published, at("12-31")), { latest: "0.3.12", days: 0, stale: false });
	});

	it("refuses a pin npm never published", () => {
		assert.throws(() => sdkPinStaleness("0.4.0", published, at("11-02")), /0\.4\.0/u);
	});
});

describe("--sdk-currency against a registry (omo#8700)", () => {
	const manifest = JSON.parse(readFileSync(join(root, "packages", "coding-agent", "package.json"), "utf8"));
	const pinned = manifest.dependencies["@anthropic-ai/claude-agent-sdk"];
	const daysAgo = (days) => new Date(Date.now() - days * 86_400_000).toISOString();

	/** Runs the check against a local registry; `newerOutFor` is the age in days of the one release after the pin. */
	async function currencyRun({ newerOutFor, advisories = {}, advisoryStatus = 200 }) {
		const server = createServer((request, response) => {
			response.setHeader("content-type", "application/json");
			if (request.url.endsWith("/security/advisories/bulk")) {
				response.statusCode = advisoryStatus;
				response.end(JSON.stringify(advisories));
				return;
			}
			const time = { [pinned]: daysAgo(200), "99.0.0": daysAgo(newerOutFor) };
			const versions = Object.fromEntries(Object.keys(time).map((version) => [version, { version }]));
			response.end(JSON.stringify({ name: "@anthropic-ai/claude-agent-sdk", "dist-tags": { latest: "99.0.0" }, versions, time }));
		});
		const dir = mkdtempSync(join(tmpdir(), "senpi-8700-registry-"));
		try {
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const child = spawn(process.execPath, [script, "--sdk-currency"], {
				env: {
					...process.env,
					npm_config_registry: `http://127.0.0.1:${server.address().port}/`,
					npm_config_cache: dir,
				},
			});
			let output = "";
			child.stdout.on("data", (chunk) => (output += chunk));
			child.stderr.on("data", (chunk) => (output += chunk));
			const [status] = await once(child, "close");
			return { status, output };
		} finally {
			server.close();
			rmSync(dir, { recursive: true, force: true });
		}
	}

	it("passes while a newer release is recent", async () => {
		const { status, output } = await currencyRun({ newerOutFor: 3 });
		assert.equal(status, 0, output);
	});

	it("names the pin, the newest version and the age when it is too old", async () => {
		const { status, output } = await currencyRun({ newerOutFor: 40 });
		assert.equal(status, 1, output);
		for (const part of [pinned, "99.0.0", "40 days"]) assert.ok(output.includes(part), `${part} missing: ${output}`);
	});

	it("fails at once on a security advisory for the bundled Claude Code, however new the pin is", async () => {
		const url = "https://github.com/advisories/GHSA-test-test-test";
		const advisories = { "@anthropic-ai/claude-code": [{ url, title: "Approval bypass", severity: "high" }] };
		const { status, output } = await currencyRun({ newerOutFor: 0, advisories });
		assert.equal(status, 1, output);
		for (const part of [pinned, "99.0.0", url]) assert.ok(output.includes(part), `${part} missing: ${output}`);
	});

	it("fails when the advisories cannot be read", async () => {
		const { status, output } = await currencyRun({ newerOutFor: 3, advisoryStatus: 503 });
		assert.equal(status, 1, output);
		assert.match(output, /503/u);
	});
});
