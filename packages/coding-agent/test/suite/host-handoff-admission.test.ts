import { describe, expect, it } from "vitest";
import { engineBuildIdentityFrom } from "../../src/core/engine-build-identity.ts";
import { HANDOFF_ADMISSION_TTL_MS, HostHandoffAdmissions } from "../../src/modes/rpc/host-handoff-admission.ts";

const RUNNING = engineBuildIdentityFrom({ version: "2026.6.1" });
const NEWER = engineBuildIdentityFrom({ version: "2999.1.1" });
const OLDER = engineBuildIdentityFrom({ version: "2000.1.1" });

function admissions() {
	let now = 1_000;
	let drains = 0;
	const lines: string[] = [];
	const issuer = new HostHandoffAdmissions({
		engine: RUNNING,
		drain: () => drains++,
		log: (line) => lines.push(line),
		now: () => now,
	});
	const answers: Record<string, unknown>[] = [];
	const deliver = async (answer: object) => {
		answers.push(answer as Record<string, unknown>);
	};
	return {
		issuer,
		answers,
		deliver,
		lines,
		drains: () => drains,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

function admit(engine = NEWER) {
	return { id: "a", type: "admit_handoff", successor_engine: { text: engine.text, ordinal: engine.ordinal } };
}

function grantId(answer: Record<string, unknown>): unknown {
	return (answer.data as Record<string, unknown>).admission_id;
}

const lastData = (answers: Record<string, unknown>[]) => answers.at(-1)?.data;

describe("host handoff grants", () => {
	it("drains once for the grant of its own connection, and the grant is used up", async () => {
		const rig = admissions();
		const id = grantId(rig.issuer.admit(admit(), "c1"));

		await rig.issuer.drain({ id: "d", type: "drain_for_handoff", admission_id: id }, "c1", rig.deliver);
		await rig.issuer.drain({ id: "d2", type: "drain_for_handoff", admission_id: id }, "c1", rig.deliver);

		expect(rig.answers.map((answer) => answer.data)).toEqual([
			{ draining: true },
			expect.objectContaining({ refused: "unknown_admission" }),
		]);
		expect(rig.drains()).toBe(1);
	});

	it("refuses a grant once it has expired", async () => {
		const rig = admissions();
		const id = grantId(rig.issuer.admit(admit(), "c1"));
		rig.advance(HANDOFF_ADMISSION_TTL_MS);

		await rig.issuer.drain({ id: "d", type: "drain_for_handoff", admission_id: id }, "c1", rig.deliver);

		expect(lastData(rig.answers)).toMatchObject({ refused: "unknown_admission" });
		expect(rig.drains()).toBe(0);
	});

	it("drains for no grant after a refusal, a release, or on another connection", async () => {
		const rig = admissions();
		const id = grantId(rig.issuer.admit(admit(), "c1"));
		expect(rig.issuer.admit(admit(OLDER), "c2").data).toMatchObject({ refused: "older_engine" });

		await rig.issuer.drain({ id: "d", type: "drain_for_handoff", admission_id: id }, "c2", rig.deliver);
		expect(rig.issuer.admit(admit(OLDER), "c1").data).toMatchObject({ refused: "older_engine" });
		await rig.issuer.drain({ id: "d", type: "drain_for_handoff", admission_id: id }, "c1", rig.deliver);
		const second = grantId(rig.issuer.admit(admit(), "c3"));
		rig.issuer.release("c3");
		await rig.issuer.drain({ id: "d", type: "drain_for_handoff", admission_id: second }, "c3", rig.deliver);

		expect(rig.answers.map((answer) => answer.data)).toEqual([
			expect.objectContaining({ refused: "unknown_admission" }),
			expect.objectContaining({ refused: "unknown_admission" }),
			expect.objectContaining({ refused: "unknown_admission" }),
		]);
		expect(rig.drains()).toBe(0);
	});
});
