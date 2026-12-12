import { describe, expect, it } from "vitest";
import { type EngineBuildIdentity, engineBuildIdentityFrom } from "../../src/core/engine-build-identity.ts";
import { HANDOFF_ADMISSION_TTL_MS, HostHandoffAdmissions } from "../../src/modes/rpc/host-handoff-admission.ts";
import type { PublicSocketOwner } from "../../src/modes/rpc/host-public-owner.ts";

const RUNNING = engineBuildIdentityFrom({ version: "2026.6.1" });
const NEWER = engineBuildIdentityFrom({ version: "2999.1.1" });
const OLDER = engineBuildIdentityFrom({ version: "2000.1.1" });
const OPERATOR_NONCE = "operator-consent";

type Owner = (PublicSocketOwner & { readonly self: boolean }) | undefined;

function admissions() {
	let now = 1_000;
	let drains = 0;
	let sessions = 0;
	// By default the successor that took the public socket runs the engine the grant admitted.
	let owner: Owner = { instanceId: "successor", engine: NEWER, self: false };
	const consents: unknown[] = [];
	const lines: string[] = [];
	const issuer = new HostHandoffAdmissions({
		engine: RUNNING,
		drain: () => drains++,
		log: (line) => lines.push(line),
		consent: async (nonce) => {
			consents.push(nonce);
			return nonce === OPERATOR_NONCE;
		},
		publicOwner: async () => owner,
		sessionCount: () => sessions,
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
		consents,
		drains: () => drains,
		advance: (ms: number) => {
			now += ms;
		},
		ownerIs: (next: Owner) => {
			owner = next;
		},
		holdSessions: (count: number) => {
			sessions = count;
		},
	};
}

function admit(engine: EngineBuildIdentity = NEWER, extra: Record<string, unknown> = {}) {
	return {
		id: "a",
		type: "admit_handoff",
		successor_engine: { text: engine.text, ordinal: engine.ordinal },
		...extra,
	};
}

function grantId(answer: Record<string, unknown>): unknown {
	return (answer.data as Record<string, unknown>).admission_id;
}

const drainFor = (id: unknown) => ({ id: "d", type: "drain_for_handoff", admission_id: id });
const lastData = (answers: Record<string, unknown>[]) => answers.at(-1)?.data;

describe("host handoff grants", () => {
	it("drains once for the grant of its own connection, and the grant is used up", async () => {
		const rig = admissions();
		const id = grantId(await rig.issuer.admit(admit(), "c1"));

		await rig.issuer.drain(drainFor(id), "c1", rig.deliver);
		await rig.issuer.drain(drainFor(id), "c1", rig.deliver);

		expect(rig.answers.map((answer) => answer.data)).toEqual([
			{ draining: true },
			expect.objectContaining({ refused: "unknown_admission" }),
		]);
		expect(rig.drains()).toBe(1);
	});

	it("refuses a grant once it has expired", async () => {
		const rig = admissions();
		const id = grantId(await rig.issuer.admit(admit(), "c1"));
		rig.advance(HANDOFF_ADMISSION_TTL_MS);

		await rig.issuer.drain(drainFor(id), "c1", rig.deliver);

		expect(lastData(rig.answers)).toMatchObject({ refused: "unknown_admission" });
		expect(rig.drains()).toBe(0);
	});

	it("drains for no grant after a refusal, a release, or on another connection", async () => {
		const rig = admissions();
		const id = grantId(await rig.issuer.admit(admit(), "c1"));
		expect((await rig.issuer.admit(admit(OLDER), "c2")).data).toMatchObject({ refused: "older_engine" });

		await rig.issuer.drain(drainFor(id), "c2", rig.deliver);
		expect((await rig.issuer.admit(admit(OLDER), "c1")).data).toMatchObject({ refused: "older_engine" });
		await rig.issuer.drain(drainFor(id), "c1", rig.deliver);
		const second = grantId(await rig.issuer.admit(admit(), "c3"));
		rig.issuer.release("c3");
		await rig.issuer.drain(drainFor(second), "c3", rig.deliver);

		expect(rig.answers.map((answer) => answer.data)).toEqual([
			expect.objectContaining({ refused: "unknown_admission" }),
			expect.objectContaining({ refused: "unknown_admission" }),
			expect.objectContaining({ refused: "unknown_admission" }),
		]);
		expect(rig.drains()).toBe(0);
	});
});

describe("the engine a grant admitted is checked against the engine that took the public socket", () => {
	it.each<[string, Owner]>([
		["reports an older engine than it was admitted on", { instanceId: "successor", engine: OLDER, self: false }],
		["reports no engine", { instanceId: "successor", engine: undefined, self: false }],
		["does not answer", undefined],
	])("refuses the drain when the generation on the public socket %s", async (_label, owner) => {
		const rig = admissions();
		const id = grantId(await rig.issuer.admit(admit(NEWER), "c1"));
		rig.ownerIs(owner);

		await rig.issuer.drain(drainFor(id), "c1", rig.deliver);

		expect(lastData(rig.answers)).toMatchObject({ refused: "successor_mismatch", detail: expect.any(String) });
		expect(rig.drains()).toBe(0);
		expect(rig.lines.at(-1)).toMatch(/drain_for_handoff refused .*still serving/);
	});

	it("drains with no successor in place only while it holds no session", async () => {
		const rig = admissions();
		rig.ownerIs({ instanceId: "this-host", engine: RUNNING, self: true });
		rig.holdSessions(1);
		const busy = grantId(await rig.issuer.admit(admit(RUNNING), "c1"));
		await rig.issuer.drain(drainFor(busy), "c1", rig.deliver);
		rig.holdSessions(0);
		const idle = grantId(await rig.issuer.admit(admit(RUNNING), "c1"));
		await rig.issuer.drain(drainFor(idle), "c1", rig.deliver);

		expect(rig.answers.map((answer) => answer.data)).toEqual([
			expect.objectContaining({ refused: "successor_mismatch" }),
			{ draining: true },
		]);
		expect(rig.drains()).toBe(1);
	});
});

describe("allow_downgrade needs the operator's consent", () => {
	it("ignores allow_downgrade that presents no consent, logs it, and judges the engine as stated", async () => {
		const rig = admissions();

		const bare = await rig.issuer.admit(admit(OLDER, { allow_downgrade: true }), "c1");
		const forged = await rig.issuer.admit(
			admit(OLDER, { allow_downgrade: true, downgrade_consent: "guessed" }),
			"c2",
		);

		expect(bare.data).toMatchObject({ refused: "older_engine" });
		expect(forged.data).toMatchObject({ refused: "older_engine" });
		expect(rig.lines.filter((line) => line.startsWith("allow_downgrade ignored"))).toHaveLength(2);
		expect(rig.consents).toEqual([undefined, "guessed"]);
	});

	it("admits an older successor on the operator's consent, still bound to the engine it stated", async () => {
		const rig = admissions();
		const id = grantId(
			await rig.issuer.admit(admit(OLDER, { allow_downgrade: true, downgrade_consent: OPERATOR_NONCE }), "c1"),
		);
		expect(id).toEqual(expect.any(String));
		rig.ownerIs({ instanceId: "successor", engine: OLDER, self: false });

		await rig.issuer.drain(drainFor(id), "c1", rig.deliver);

		expect(lastData(rig.answers)).toEqual({ draining: true });
		expect(rig.lines.some((line) => line.includes("by the operator's allow_downgrade"))).toBe(true);
	});

	it("never asks for a consent a request without allow_downgrade does not need", async () => {
		const rig = admissions();

		await rig.issuer.admit(admit(NEWER, { downgrade_consent: OPERATOR_NONCE }), "c1");

		expect(rig.consents).toEqual([]);
	});
});
