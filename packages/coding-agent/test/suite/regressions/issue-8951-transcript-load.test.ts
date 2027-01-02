import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	loadEntriesFromFile,
	loadEntriesFromFileAsync,
	SESSION_READ_BUFFER_SIZE,
} from "../../../src/core/session-entry-file.ts";
import {
	BaseContentHash,
	loadedContentFingerprints,
	loadedFileIdentities,
} from "../../../src/core/session-file-identity.ts";
import { SessionFilePages } from "../../../src/core/session-file-pages.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { TranscriptFile } from "../../../src/core/session-transcript-file.ts";

// senpi#8951: the async reader spends a slice budget on each row. Capturing its base must not replay them all.
let directory = "";
let path = "";
const header = '{"type":"session","version":3,"id":"first"}';
const torn = '{"bad":{"type":"label","id":"λ","parentId":null,"timestamp":"t"}';
const last = '{"type":"message","id":"e","parentId":"λ"}';

beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "senpi-8951-"));
	path = join(directory, "session.jsonl");
});
afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

const hash = (text: string) => createHash("sha256").update(text).digest("hex");

for (const mode of ["sync", "async"]) {
	it(`publishes the ${mode} load's exact counted lines and ids without revisiting the entries`, async () => {
		await writeFile(path, `${header}\r\n0\n{bad\n\n7\n${torn}\n${last}`);
		const entries =
			mode === "sync" ? loadEntriesFromFile(path, true) : await loadEntriesFromFileAsync(path, undefined, true);
		const identity = loadedFileIdentities.get(entries);
		if (!identity) throw new Error("missing descriptor capture");
		let reads = 0;
		for (const entry of entries) {
			if (typeof entry !== "object") continue;
			const { id } = entry;
			Object.defineProperty(entry, "id", {
				get() {
					reads++;
					return id;
				},
			});
		}

		const file = new TranscriptFile();
		let publishes = 0;
		file.capture(identity, entries, () => publishes++);
		await file.ready;

		const { dev, ino } = await stat(path, { bigint: true });
		expect(publishes).toBe(1);
		expect(file.base).toEqual({
			fileIdentity: { path, dev: String(dev), ino: String(ino) },
			count: 4,
			idFingerprint: hash("session\0first\nundefined\0undefined\nlabel\0λ\nmessage\0e\n"),
			contentFingerprint: hash(`senpi-recovery-base/1/sha256\0${header}\r\n7\n${torn}\n${last}\n`),
		});
		expect(file.history).toBe(3);
		expect(reads).toBe(0);
	});
}

it("uses the indexed bytes only when they encode the complete counted line", async () => {
	const valid = '{"type":"custom","id":"a","data":"🐚 한글"}\r';
	const malformed = Buffer.concat([
		Buffer.from('{"type":"custom","id":"b","data":"'),
		Buffer.from([0x80]),
		Buffer.from('"}'),
	]);
	const split = JSON.stringify({ type: "custom", id: "c", data: "x".repeat(SESSION_READ_BUFFER_SIZE) });
	const recovered = 'torn{"type":"custom","id":"d","timestamp":"t","parentId":null}';
	await writeFile(
		path,
		Buffer.concat([
			Buffer.from([header, "", "{bad", valid, ""].join("\n")),
			malformed,
			Buffer.from(["", split, recovered, last].join("\n")),
		]),
	);
	const expected = hash(
		"senpi-recovery-base/1/sha256\0" + [header, valid, malformed.toString(), split, recovered, last, ""].join("\n"),
	);
	const input = vi.spyOn(BaseContentHash.prototype, "line");
	try {
		for (const mode of ["async", "sync"]) {
			const pages = new SessionFilePages(path, 3);
			const entries =
				mode === "async"
					? await loadEntriesFromFileAsync(path, undefined, true, pages)
					: loadEntriesFromFile(path, true, pages);
			await loadedFileIdentities.get(entries);
			expect(loadedContentFingerprints.get(entries)).toBe(expected);
			// Only the malformed line is fingerprinted as its decoded text. A line that spans reads is read into place,
			// so its bytes are the complete line too, like those of the final line without a newline.
			expect(input.mock.calls.map(([line]) => typeof line === "string")).toEqual([
				false,
				false,
				true,
				false,
				false,
				false,
			]);
			input.mockClear();
		}
	} finally {
		input.mockRestore();
	}
});

it("hashes complete records across short, long and non-ASCII ids and ignores a superseded load", async () => {
	const ids = [...Array.from({ length: 150 }, (_, i) => `λ${i}`), "🚀".repeat(1536), "\ud800", "end"];
	const rows = ids.map((id) => JSON.stringify({ type: "label", id, parentId: null }));
	await writeFile(path, [header, ...rows].join("\n"));
	const entries = await loadEntriesFromFileAsync(path, undefined, true);
	const identity = loadedFileIdentities.get(entries);
	if (!identity) throw new Error("missing descriptor capture");
	const file = new TranscriptFile();
	file.capture(identity, entries, () => {});
	await file.ready;
	expect(file.base?.idFingerprint).toBe(hash("session\0first\n" + ids.map((id) => `label\0${id}\n`).join("")));
	expect(file.history).toBe(ids.length);

	const lastEntry = entries.at(-1);
	if (!lastEntry) throw new Error("missing final entry");
	lastEntry.id = "rewritten";
	const changed = ids.with(-1, "rewritten");
	file.capture(
		identity.then((value) => value),
		entries,
		() => {},
	);
	await file.ready;
	expect(file.base?.idFingerprint).toBe(hash("session\0first\n" + changed.map((id) => `label\0${id}\n`).join("")));
});

it("publishes the migrated ids and bytes when the writer reuses the loaded array", async () => {
	const legacy = [
		{ type: "session", id: "legacy", timestamp: "t", cwd: directory },
		{ type: "message", timestamp: "t", message: { role: "user", content: "hello", timestamp: 1 } },
	];
	await writeFile(path, legacy.map((record) => JSON.stringify(record)).join("\n"));
	const previous = process.env.SENPI_ENGINE_SOCKET_COMPACT_UPDATES;
	process.env.SENPI_ENGINE_SOCKET_COMPACT_UPDATES = "1";
	let manager: SessionManager | undefined;
	try {
		manager = await SessionManager.openAsync(path, directory);
		const written = await readFile(path, "utf8");
		const { dev, ino } = await stat(path, { bigint: true });
		const [message] = await manager.getEntries();
		if (!message?.id) throw new Error("the migration did not assign an id");
		expect(written).toContain(`"id":"${message.id}"`);
		const snapshot = manager.beginTranscriptJournal();
		expect(snapshot.find((change) => change.kind === "replace")?.base).toEqual({
			fileIdentity: { path, dev: String(dev), ino: String(ino) },
			count: 2,
			idFingerprint: hash(`session\0legacy\nmessage\0${message.id}\n`),
			contentFingerprint: hash(`senpi-recovery-base/1/sha256\0${written}`),
		});
	} finally {
		manager?.dispose();
		if (previous === undefined) delete process.env.SENPI_ENGINE_SOCKET_COMPACT_UPDATES;
		else process.env.SENPI_ENGINE_SOCKET_COMPACT_UPDATES = previous;
	}
});

it("leaves non-coercible ids to the consumer and keeps capture optional", async () => {
	await writeFile(path, `${header}\n{"type":"label","id":{"toString":0}}`);
	const entries = loadEntriesFromFile(path);
	expect(loadedFileIdentities.has(entries)).toBe(false);
	expect(loadedContentFingerprints.has(entries)).toBe(false);
	const loaded = await loadEntriesFromFileAsync(path, undefined, true);
	expect(loaded).toEqual(entries);
	await loadedFileIdentities.get(loaded);
});
