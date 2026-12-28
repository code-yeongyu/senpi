import fs from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import { deliveryGate, observeSummaryRetries, providerWait } from "../../../src/core/delivery-timing.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
});

function capture() {
	vi.stubEnv("SENPI_DELIVERY_TIMING", "1");
	const lines: string[] = [];
	const write = fs.write;
	vi.spyOn(fs, "write").mockImplementation((fd, chunk, ...args) => {
		if (fd !== 2 || typeof chunk !== "string" || !chunk.startsWith("senpi delivery-timing "))
			return Reflect.apply(write, fs, [fd, chunk, ...args]);
		lines.push(chunk.replace(/^senpi delivery-timing /, "").trim());
		const callback = args.at(-1);
		if (typeof callback === "function") callback(null, chunk.length, chunk);
	});
	return lines;
}

it("times a prompt's provider backoff apart from a rate-limit wait", () => {
	const lines = capture();
	let tick = 0;
	vi.spyOn(performance, "now").mockImplementation(() => tick);
	const wait = providerWait();
	wait({ type: "auto_retry_start", errorMessage: "503 overloaded" });
	tick += 40;
	wait({ type: "agent_start" });
	wait({ type: "auto_retry_start", errorMessage: "429 rate_limit_error" });
	tick += 90;
	wait({ type: "auto_retry_end" });
	expect(lines).toEqual([
		"provider.retry_wait start",
		"provider.retry_wait finish 40.000ms",
		"provider.rate_limit_wait start",
		"provider.rate_limit_wait finish 90.000ms",
	]);
});

it("names a summary request's rate-limit backoff apart from its other retries", async () => {
	const lines = capture();
	let tick = 0;
	vi.spyOn(performance, "now").mockImplementation(() => tick);
	await deliveryGate(true, "pre_prompt", async () => {
		const hooks = observeSummaryRetries({});
		await hooks?.onRetryScheduled?.(1, 3, 1000, "429 Too Many Requests");
		tick += 25;
		await hooks?.onRetryAttemptStart?.();
	});
	expect(lines).toEqual([
		"pre_prompt start",
		"pre_prompt.rate_limit_wait start",
		"pre_prompt.rate_limit_wait finish 25.000ms",
		"pre_prompt finish 25.000ms",
	]);
});
