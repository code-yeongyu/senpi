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
// runCase asserts the event sequence and termination of these; they have no table output to compare.
const probes = new Set(["W08", "W09", "W10", "W11", "W17"]);
const held = { probe: "held" };

async function observe(command: string, c: ConformanceCase) {
	if (c.id === "W12") {
		const results = await Promise.all(Array.from({ length: 8 }, () => runCase(command, c)));
		const ids = results.filter((r) => r.exit === 0).map((r) => r.stdout.toString().trim());
		return { ids: new Set(ids.filter((id) => /^\d+$/.test(id))).size };
	}
	const result = await runCase(command, c);
	if (probes.has(c.id)) return held;
	const output = result.stdout.toString().replaceAll("\r\n", "\n");
	const stdout = c.id === "W14" ? output.replaceAll("\\", "/") : output;
	return { stdout, exit: result.exit, stderr: result.stderr.toString() };
}
function expected(c: ConformanceCase) {
	if (c.id === "W12") return { ids: 8 };
	return probes.has(c.id) ? held : { ...c.expect, stderr: expect.any(String) };
}
describe(`shell conformance (${leg})`, () => {
	for (const c of selected) {
		it(c.id, async () => {
			ran++;
			// Every command is observed before anything is compared, so a mismatch names each one that produced it.
			const commands = { executable, ...(c.oracle && oracle ? { oracle } : {}) };
			const observed = await Promise.all(
				Object.entries(commands).map(async ([role, command]) => [
					`${role} ${command}`,
					await observe(command, c).catch((error: unknown) => ({ error: String(error) })),
				]),
			);
			expect(Object.fromEntries(observed)).toEqual(
				Object.fromEntries(observed.map(([label]) => [label, expected(c)])),
			);
			passed++;
		});
	}
});
afterAll(() => {
	const failed = ran - passed;
	process.stderr.write(
		`\nCONFORMANCE leg=${leg} cases=${ran} expected=${selected.length} passed=${passed} failed=${failed}\n`,
	);
	expect(ran).toBe(selected.length);
	expect(ran).toBeGreaterThan(0);
});
