import { afterAll, describe, expect, it } from "vitest";
import { type ConformanceCase, conformanceCases } from "./cases.ts";
import { runCase } from "./run-case.ts";

const executable = process.env.SENPI_SHELL_CONFORMANCE_EXE;
if (!executable) throw new Error("SENPI_SHELL_CONFORMANCE_EXE is required");
const leg = process.env.SENPI_SHELL_CONFORMANCE_LEG;
if (leg !== "oracle" && leg !== "git-free") throw new Error("SENPI_SHELL_CONFORMANCE_LEG must be oracle or git-free");
const oracle =
	leg === "oracle"
		? (process.env.SENPI_SHELL_CONFORMANCE_ORACLE ?? (process.platform === "win32" ? undefined : "/bin/bash"))
		: undefined;
if (leg === "oracle" && !oracle) throw new Error("SENPI_SHELL_CONFORMANCE_ORACLE is required");
const selected = conformanceCases.filter(
	(c) =>
		c.legs.includes(leg) && (!c.platform || process.platform === c.platform) && (oracle !== executable || c.oracle),
);
let passed = 0,
	ran = 0;
async function check(command: string, c: ConformanceCase) {
	if (c.id === "W12") {
		const results = await Promise.all(Array.from({ length: 8 }, () => runCase(command, c)));
		const ids = results.map((r) => {
			expect(r.exit).toBe(0);
			const id = r.stdout.toString().trim();
			expect(id).toMatch(/^\d+$/);
			return id;
		});
		expect(new Set(ids).size).toBe(8);
		return;
	}
	const result = await runCase(command, c);
	// The interactive probes assert their event sequence and termination in runCase.
	if (["W08", "W09", "W10", "W11"].includes(c.id)) return;
	const output = result.stdout.toString().replaceAll("\r\n", "\n");
	const stdout = c.id === "W14" ? output.replaceAll("\\", "/") : output;
	expect({ stdout, exit: result.exit }, result.stderr.toString()).toEqual(c.expect);
}
describe(`shell conformance (${leg})`, () => {
	for (const c of selected) {
		it(c.id, async () => {
			ran++;
			const commands = c.oracle && oracle ? [executable, oracle] : [executable];
			await Promise.all(commands.map((command) => check(command, c)));
			passed++;
		});
	}
});
afterAll(() => {
	const failed = ran - passed;
	process.stderr.write(
		`CONFORMANCE leg=${leg} cases=${ran} expected=${selected.length} passed=${passed} failed=${failed}\n`,
	);
	expect(ran).toBe(selected.length);
	expect(ran).toBeGreaterThan(0);
});
