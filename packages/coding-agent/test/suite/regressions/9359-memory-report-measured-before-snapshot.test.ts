import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryReportSessionSource } from "../../../src/core/memory-report/memory-report-registry.ts";
import { writeMemoryReports } from "../../../src/core/memory-report/memory-report-write.ts";

describe("senpi#9359 memory report captures main-thread footprint before heap snapshot allocation", () => {
	const dirs: string[] = [];
	const prevSnapshotEnv = process.env.SENPI_MEMORY_REPORT_SNAPSHOT;

	afterEach(() => {
		vi.restoreAllMocks();
		if (prevSnapshotEnv === undefined) delete process.env.SENPI_MEMORY_REPORT_SNAPSHOT;
		else process.env.SENPI_MEMORY_REPORT_SNAPSHOT = prevSnapshotEnv;
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	it("reads main-thread memory before generating the heap snapshot so snapshot buffers do not inflate footprint", async () => {
		const dir = mkdtempSync(join(tmpdir(), "senpi-9359-memreport-"));
		dirs.push(dir);
		const sessionFile = join(dir, "session.jsonl");
		process.env.SENPI_MEMORY_REPORT_SNAPSHOT = "v8";

		const order: string[] = [];
		let snapshotAllocatedBytes = 0;
		const origMemoryUsage = process.memoryUsage.bind(process);
		vi.spyOn(process, "memoryUsage").mockImplementation((() => {
			order.push("memoryUsage");
			const base = origMemoryUsage();
			return { ...base, external: base.external + snapshotAllocatedBytes };
		}) as typeof process.memoryUsage);

		const bunObj = Reflect.get(globalThis, "Bun") as { generateHeapSnapshot?: (fmt?: string) => string } | undefined;
		if (bunObj && typeof bunObj.generateHeapSnapshot === "function") {
			vi.spyOn(bunObj, "generateHeapSnapshot").mockImplementation(() => {
				order.push("snapshot");
				snapshotAllocatedBytes = 64 * 1024 * 1024;
				return '{"snapshot":{"meta":{}},"nodes":[],"edges":[],"strings":[]}';
			});
		}

		const source: MemoryReportSessionSource = {
			sessionId: () => "sess-9359",
			sessionFile: () => sessionFile,
			reporters: () => [],
			residentStore: () => ({ entries: 0, approxBytes: 0, utf8Bytes: 0 }),
			runtimeMessages: () => ({ count: 0, utf16Units: 0, representationBytes: 0 }),
			sessionIndex: () => ({ fileEntries: 0, indexedEntries: 0 }),
		};

		const [outcome] = await writeMemoryReports([source]);
		expect(outcome?.ok).toBe(true);
		if (!outcome?.ok) throw new Error("expected ok outcome");
		expect(outcome.heapSnapshot).toBeDefined();

		const report = JSON.parse(readFileSync(outcome.path, "utf8")) as {
			main: { external: number };
			heapSnapshot?: string;
		};
		expect(report.heapSnapshot).toBe(outcome.heapSnapshot);

		// When Bun.generateHeapSnapshot is present, memoryUsage MUST be sampled BEFORE snapshot allocation!
		if (bunObj && typeof bunObj.generateHeapSnapshot === "function") {
			expect(order).toEqual(["memoryUsage", "snapshot"]);
		}
		// Report external memory must not reflect the +64 MiB post-snapshot spike
		const cleanBase = origMemoryUsage().external;
		expect(report.main.external).toBeLessThan(cleanBase + 32 * 1024 * 1024);
	});
});
