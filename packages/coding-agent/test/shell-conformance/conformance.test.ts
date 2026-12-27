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
	const result = await runCase(command, c);
	if (probes.has(c.id)) return held;
	if (c.id === "W12") return { ids: new Set(result.stdout.toString().match(/^\d+$/gm)).size, exit: result.exit };
	const output = result.stdout.toString().replaceAll("\r\n", "\n");
	const stdout = c.id === "W14" ? output.replaceAll("\\", "/") : output;
	return { stdout, exit: result.exit, stderr: result.stderr.toString() };
}
function expected(role: string, c: ConformanceCase) {
	if (c.id === "W12") return { ids: 8, exit: 0 };
	if (probes.has(c.id)) return held;
	const stdout = role === "executable" ? (c.exeExpect?.stdout ?? c.expect.stdout) : c.expect.stdout;
	return { stdout, exit: c.expect.exit, stderr: expect.any(String) };
}
describe(`shell conformance (${leg})`, () => {
	for (const c of selected) {
		it(c.id, async () => {
			ran++;
			// Every command is observed before anything is compared, so a mismatch names each one that produced it.
			const commands = { executable, ...(c.oracle && oracle ? { oracle } : {}) };
			const startedAt = performance.now();
			const observed = await Promise.all(
				Object.entries(commands).map(async ([role, command]) => ({
					label: `${role} ${command}`,
					actual: await observe(command, c).catch((error: unknown) => ({ error: String(error) })),
					expected: expected(role, c),
				})),
			);
			const took = `${c.id} took ${Math.round(performance.now() - startedAt)} ms`;
			expect(Object.fromEntries(observed.map((o) => [o.label, o.actual])), took).toEqual(
				Object.fromEntries(observed.map((o) => [o.label, o.expected])),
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
