import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	unlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectTrustStore } from "../../../src/core/trust-manager.ts";

let dir: string;
let file: string;
let project: string;
let store: ProjectTrustStore;

beforeEach(() => {
	dir = realpathSync(mkdtempSync(join(tmpdir(), "trust-reads-")));
	file = join(dir, "trust.json");
	project = join(dir, "project");
	mkdirSync(project);
	store = new ProjectTrustStore(dir);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

// senpi#8986: RPC creates a store per observation. Count only real parses of this fixture.
it("decodes one unchanged store once across fresh instances and stable async reads", async () => {
	const text = JSON.stringify({ [dir]: true, [project]: null });
	writeFileSync(file, text);
	const parse = vi.spyOn(JSON, "parse");
	try {
		expect(store.get(dir)).toBe(true);
		expect(new ProjectTrustStore(dir).getNearestEntry(project)).toEqual({ path: project, decision: null });
		expect(await store.readNearestEntry(project)).toEqual({
			revision: await store.revision(),
			entry: { path: project, decision: null },
		});
		expect(parse.mock.calls.filter(([input]) => input === text)).toHaveLength(1);
	} finally {
		parse.mockRestore();
	}
});

it("retains at most one bounded store and still validates oversized inputs", () => {
	const other = join(project, "trust.json");
	const second = new ProjectTrustStore(project);
	const small = JSON.stringify({ [project]: true }).padEnd(256 * 1024);
	const large = small + " ";
	writeFileSync(file, small);
	writeFileSync(other, small);
	const parse = vi.spyOn(JSON, "parse");
	try {
		expect(store.get(project)).toBe(true);
		expect(store.get(project)).toBe(true);
		expect(second.get(project)).toBe(true);
		expect(store.get(project)).toBe(true);
		expect(parse.mock.calls.filter(([input]) => input === small)).toHaveLength(3);
		writeFileSync(file, large);
		expect(store.get(project)).toBe(true);
		expect(store.get(project)).toBe(true);
		expect(parse.mock.calls.filter(([input]) => input === large)).toHaveLength(2);
		writeFileSync(file, large + "!");
		expect(() => store.get(project)).toThrow(/Failed to read trust store/);
	} finally {
		parse.mockRestore();
	}
});

it("observes in-place revocation with restored timestamps and never falls back on errors or deletion", async () => {
	const time = new Date("2026-01-01T00:00:00Z");
	const publish = (decision: boolean | null | string) => {
		writeFileSync(file, JSON.stringify({ [dir]: true, [project]: decision }));
		utimesSync(file, time, time);
	};
	publish(true);
	expect(store.get(project)).toBe(true);
	publish(null);
	expect(store.getNearestEntry(project)).toEqual({ path: project, decision: null });
	publish("true");
	expect(() => store.get(project)).toThrow(/Invalid trust store/);
	expect(() => store.get(project)).toThrow(/Invalid trust store/);
	publish(false);
	expect((await store.readNearestEntry(project)).entry?.decision).toBe(false);
	unlinkSync(file);
	expect(store.getNearestEntry(project)).toBeNull();
	expect((await store.readNearestEntry(project)).entry).toBeNull();
});

it("resolves the current workspace link on every lookup of identical text", () => {
	const link = join(dir, "link");
	const other = join(dir, "other");
	mkdirSync(other);
	writeFileSync(file, JSON.stringify({ [dir]: true, [other]: false }));
	symlinkSync(project, link, "dir");
	expect(store.get(link)).toBe(true);
	unlinkSync(link);
	symlinkSync(other, link, "dir");
	expect(store.get(link)).toBe(false);
});

it("keeps a rejected writer's edits out of the published snapshot", async () => {
	const text = JSON.stringify({ [dir]: false, [project]: true });
	writeFileSync(file, text);
	expect(store.get(project)).toBe(true);
	mkdirSync(file + ".generation.next");
	await expect(store.setMany([{ path: project, decision: null }])).rejects.toThrow();
	expect(readFileSync(file, "utf8")).toBe(text);
	expect(new ProjectTrustStore(dir).get(project)).toBe(true);
});
