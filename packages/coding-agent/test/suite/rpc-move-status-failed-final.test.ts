/**
 * A `failed` move record says, on the wire, that it is final: no import of the move lands after it, one still running
 * included (senpi#6417). A sender reads that mark to give its session back; an engine that does not send it keeps the
 * sender's copy sealed, because its running import may still land.
 */
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { MoveLedger } from "../../src/core/session-move/move-ledger.ts";
import { statusAnswer, wireAnswer } from "../../src/modes/rpc/session-move-landed.ts";
import { MOVE, root } from "./session-move-fixture.ts";

const ledgerWith = async (record: "receiving" | "failed") => {
	const ledger = new MoveLedger(join(root(), "ledger"));
	await ledger.prepare(MOVE);
	if (record === "failed") await ledger.fail(MOVE, "import_failed");
	return ledger;
};

describe("a failed move record on the wire", () => {
	it("#given a failed record #when status is asked #then the answer says it is final", async () => {
		const ledger = await ledgerWith("failed");

		expect(await statusAnswer(ledger, MOVE, undefined)).toEqual({
			state: "failed",
			reason: "import_failed",
			final: true,
		});
	});

	it("#given a failed record #when it is cancelled #then the cancel's answer says it is final too", async () => {
		const ledger = await ledgerWith("failed");

		const record = await ledger.decline(MOVE, "cancelled");
		if (record.state === "ready") throw new Error("the record is still ready");

		expect(wireAnswer(record)).toEqual({
			state: "failed",
			reason: "import_failed",
			final: true,
		});
	});

	it("#given a record that is not failed #when status is asked #then no final mark is added", async () => {
		const ledger = await ledgerWith("receiving");

		expect(await statusAnswer(ledger, MOVE, undefined)).not.toHaveProperty("final");
	});
});
