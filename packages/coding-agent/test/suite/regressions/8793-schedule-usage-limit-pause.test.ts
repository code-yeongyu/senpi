import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runDeliveryProcess } from "../../../src/cli/schedule-delivery.ts";
import type {
	Delivery,
	ScheduledPromptEvent,
} from "../../../src/core/extensions/builtin/schedule/delivery-contract.ts";
import { runDueJobs } from "../../../src/core/extensions/builtin/schedule/runner.ts";
import { createScheduledJob, listScheduledJobs } from "../../../src/core/extensions/builtin/schedule/store.ts";
import {
	formatUsageLimitResetMarker,
	takeUsageLimitResetMarker,
	usageLimitResetsAt,
} from "../../../src/core/usage-limit-reset-marker.ts";

const T0 = Date.parse("2026-12-18T00:00:00Z");
const EVERY = 60_000;
const RESET = T0 + 3_600_000;
const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scheduleDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "senpi-8793-"));
	dirs.push(dir);
	return join(dir, "schedule");
}

/** A provider that is limited until RESET: each delivery before it is one request that fails on the limit. */
function limitedProvider() {
	const requests: number[] = [];
	const at =
		(now: number): Delivery =>
		async (_event: ScheduledPromptEvent) => {
			requests.push(now);
			return now < RESET
				? { ok: false, error: "exit code 1: usage limit", usageLimitResetsAt: RESET }
				: { ok: true };
		};
	return { requests, at };
}

function pass(dir: string, now: number, deliver: Delivery) {
	return runDueJobs({
		dir,
		now: () => now,
		deliver,
		owner: { pid: 101, processStartedAtMs: 1_000 },
		runners: async () => [],
	});
}

describe("senpi#8793 a recurring schedule pauses until a usage limit resets", () => {
	it("makes no request before the reset, then resumes, one delivery per occurrence", async () => {
		const dir = await scheduleDir();
		const job = await createScheduledJob(
			dir,
			{ sessionId: "s", sessionFile: "/s.jsonl", cwd: "/w", prompt: "ping", dueAt: T0, everyMs: EVERY },
			T0,
		);
		const provider = limitedProvider();

		const first = await pass(dir, T0 + 1_000, provider.at(T0 + 1_000));
		expect(first.events).toEqual([
			expect.objectContaining({ id: job.id, outcome: "failed", usageLimitResetsAt: RESET, nextDueAt: RESET }),
		]);
		for (let now = T0 + EVERY; now < RESET; now += EVERY) await pass(dir, now, provider.at(now));
		expect(provider.requests).toEqual([T0 + 1_000]);

		await pass(dir, RESET + 1_000, provider.at(RESET + 1_000));
		expect(provider.requests).toEqual([T0 + 1_000, RESET + 1_000]);
		expect((await listScheduledJobs(dir)).jobs.find((r) => r.state === "pending")?.job.dueAt).toBe(RESET + EVERY);
	});

	it("keeps the interval when a failure names no reset", async () => {
		const dir = await scheduleDir();
		await createScheduledJob(
			dir,
			{ sessionId: "s", sessionFile: "/s.jsonl", cwd: "/w", prompt: "ping", dueAt: T0, everyMs: EVERY },
			T0,
		);
		const result = await pass(dir, T0 + 1_000, async () => ({ ok: false, error: "exit code 1: boom" }));
		expect(result.events).toEqual([expect.objectContaining({ outcome: "failed", nextDueAt: T0 + EVERY })]);
		expect(result.events[0]).not.toHaveProperty("usageLimitResetsAt");
	});

	it("reads the reset only from a quota diagnostic in the future", () => {
		const quota = {
			providerDiagnostic: { category: "quota", evidence: "structured_code", resetsAt: RESET },
		} as const;
		expect(usageLimitResetsAt(quota, T0)).toBe(RESET);
		expect(usageLimitResetsAt(quota, RESET + 1)).toBeUndefined();
		const rateLimit = {
			providerDiagnostic: { category: "rate_limit", evidence: "structured_code", resetsAt: RESET },
		} as const;
		expect(usageLimitResetsAt(rateLimit, T0)).toBeUndefined();
		expect(takeUsageLimitResetMarker(`Usage limit reached\n${formatUsageLimitResetMarker(RESET)}`)).toEqual({
			resetsAt: RESET,
			rest: "Usage limit reached",
		});
	});

	it.skipIf(process.platform === "win32")("carries a delivery child's marker into the delivery result", async () => {
		const marker = formatUsageLimitResetMarker(RESET);
		const result = await runDeliveryProcess(
			{ command: "/bin/sh", args: ["-c", `echo 'Usage limit reached' >&2; echo '${marker}' >&2; exit 1`] },
			30_000,
		);
		expect(result).toEqual({ ok: false, error: "exit code 1: Usage limit reached", usageLimitResetsAt: RESET });
	});
});
