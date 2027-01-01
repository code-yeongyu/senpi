import { describe, expect, it } from "vitest";
import {
	startupRegistrationLine,
	startupEventLine,
	type StartupBinding,
	type StartupHandOff,
	parseStartupHandOff,
	encodeStartupHandOff,
} from "../src/modes/rpc/host-startup-wire.ts";

const binding: StartupBinding = {
	attempt: "a".repeat(32),
	endpoint: "/tmp/test.sock",
	instanceId: "instance-1",
	generation: 0,
	launchKind: "initial",
	predecessor: null,
};

describe("startup registration protocol", () => {
	it("encodes a registration line for the attempt", () => {
		expect(JSON.parse(startupRegistrationLine(binding.attempt))).toEqual({
			registered: "host",
			attempt: binding.attempt,
		});
		expect(startupRegistrationLine(binding.attempt).endsWith("\n")).toBe(true);
	});

	it("parses an old handoff without the registration report flag", () => {
		const old = JSON.stringify({ binding, role: "supervisor", budgetMs: 1000, fillers: [3, 4] });
		const parsed = parseStartupHandOff(old);
		expect(parsed?.binding.attempt).toBe(binding.attempt);
		expect(parsed?.registrationReport).toBeUndefined();
	});

	it("round-trips the new registration report flag and ignores unknown fields", () => {
		const handOff: StartupHandOff = { binding, role: "supervisor", budgetMs: 1000, registrationReport: true };
		const encoded = encodeStartupHandOff({ ...handOff, futureField: "ignored" } as StartupHandOff);
		expect(parseStartupHandOff(encoded)).toMatchObject({ registrationReport: true, budgetMs: 1000 });
		expect(
			parseStartupHandOff(encodeStartupHandOff({ binding, role: "host", budgetMs: 1000 }))?.registrationReport,
		).toBeUndefined();
	});

	it("keeps startup events separate from registration records", () => {
		const line = JSON.parse(startupEventLine(binding, "supervisor", 1, "supervisor_bootstrap")) as Record<
			string,
			unknown
		>;
		expect(line["binding"]).toEqual(binding);
		expect(line["registered"]).toBeUndefined();
	});
});
