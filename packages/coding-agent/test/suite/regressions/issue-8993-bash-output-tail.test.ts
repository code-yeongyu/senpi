import { readFileSync, unlinkSync } from "node:fs";
import { expect, it } from "vitest";
import { executeBashWithOperations } from "../../../src/core/bash-executor.ts";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "../../../src/core/tools/truncate.ts";

async function execute(chunks: Buffer[], abort = false) {
	const controller = new AbortController();
	const received: string[] = [];
	const result = await executeBashWithOperations(
		"synthetic",
		process.cwd(),
		{
			async exec(_command, _cwd, { onData }) {
				for (const chunk of chunks) onData(chunk);
				if (abort) {
					controller.abort();
					throw new Error("cancelled by caller");
				}
				return { exitCode: 0 };
			},
		},
		{
			signal: controller.signal,
			onChunk: (text) => {
				received.push(text);
			},
		},
	);
	const path = result.fullOutputPath;
	try {
		return { result, callbacks: received.join(""), spill: path ? readFileSync(path, "utf8") : undefined };
	} finally {
		if (path) unlinkSync(path);
	}
}

// senpi#8993: the final read used to evict the entire previous block, losing complete lines.
it("keeps the same complete lines and full spill when the last block is short", async () => {
	const line = "a".repeat(63) + "\n";
	const text = line.repeat(4096);
	const bytes = Buffer.from(text);
	const expected = line.repeat(DEFAULT_MAX_BYTES / 64).slice(0, -1);
	for (const last of [bytes.length, 128, 1]) {
		const chunks = last === bytes.length ? [bytes] : [bytes.subarray(0, -last), bytes.subarray(-last)];
		const { result, callbacks, spill } = await execute(chunks);
		expect(callbacks).toBe(text);
		expect(spill).toBe(text);
		expect(result.truncated).toBe(true);
		expect(result.output).toBe(expected);
	}
});

it("keeps a partial last line across a UTF-8 split, including on cancellation", async () => {
	const text = "🙂".repeat(DEFAULT_MAX_BYTES) + "end";
	const bytes = Buffer.from(text);
	const expected = "🙂".repeat(Math.floor((DEFAULT_MAX_BYTES - 3) / 4)) + "end";
	for (const abort of [false, true]) {
		const { result, callbacks, spill } = await execute([bytes.subarray(0, -5), bytes.subarray(-5)], abort);
		expect(callbacks).toBe(text);
		expect(result.cancelled).toBe(abort);
		expect(result.exitCode).toBe(abort ? undefined : 0);
		expect(spill).toBe(abort ? undefined : text);
		expect(result.truncated).toBe(true);
		expect(result.output).toBe(expected);
	}
});

it("spills the entire sanitized prefix on the first over-budget read", async () => {
	const first = "prefix\n" + "x".repeat(DEFAULT_MAX_BYTES - 7);
	const { result, callbacks, spill } = await execute([Buffer.from(first), Buffer.from("\r\n\u001b[32mend\u001b[0m")]);
	expect(spill).toBe(first + "\nend");
	expect(callbacks).toBe(spill);
	expect(result.output).toBe("x".repeat(DEFAULT_MAX_BYTES - 7) + "\nend");
	expect(result.truncated).toBe(true);
});

it("writes all earlier blocks when only the line limit is exceeded", async () => {
	const rows = "row\n".repeat(DEFAULT_MAX_LINES);
	const { result, spill } = await execute([Buffer.from("first\n"), Buffer.from(rows), Buffer.from("last\n")]);
	expect(spill).toBe("first\n" + rows + "last\n");
	expect(result.output).toBe("row\n".repeat(DEFAULT_MAX_LINES - 1) + "last");
	expect(result.truncated).toBe(true);
});
