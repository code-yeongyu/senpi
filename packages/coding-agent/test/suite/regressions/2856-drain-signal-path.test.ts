import { afterEach, describe, expect, it, vi } from "vitest";
import { GENERATION_HANDOFF_CAPABILITY, HANDOFF_ADMISSION_CAPABILITY } from "../../../src/modes/rpc/host-decision.ts";
import { idleRecountGate } from "../../../src/modes/rpc/host-handoff-unregistered.ts";
import { requestPredecessorDrain } from "../../../src/modes/rpc/host-predecessor-drain.ts";
import { recordExactStart } from "../../../src/utils/process-start-identity.ts";
import { type DaemonPidFile, readProcessStartTime } from "../../../src/utils/process-identity.ts";

// senpi#2856: the drain-signal path of the #2701 handoff, decided without any real host or timing. The gate drains the
// proven legacy predecessor only when the recount over the held connection finds no session, and the drain of a legacy
// host without an admission grant is exactly one SIGUSR1 to its proven pid.

const PREDECESSOR_PID = process.pid;
const owner = async (): Promise<DaemonPidFile> => ({
	pid: PREDECESSOR_PID,
	processStartTime: (await readProcessStartTime(PREDECESSOR_PID)) ?? null,
	...recordExactStart(PREDECESSOR_PID),
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("senpi#2856 handoff drain gate", () => {
	it.each([
		[0, true],
		[1, false],
		[undefined, false],
	])("a recount of %s sessions drains: %s", async (sessions, drains) => {
		const recount = vi.fn(async () => sessions);

		await expect(idleRecountGate({ recount })()).resolves.toBe(drains);
		expect(recount).toHaveBeenCalledTimes(1);
	});

	it("does not drain when no connection was held", async () => {
		await expect(idleRecountGate(undefined)()).resolves.toBe(false);
	});
});

describe("senpi#2856 predecessor drain signal", () => {
	function capturedKills() {
		return vi.spyOn(process, "kill").mockImplementation(() => true);
	}

	it("sends a legacy predecessor without a grant exactly one SIGUSR1", async () => {
		const predecessor = await owner();
		const kill = capturedKills();

		await requestPredecessorDrain({
			owner: predecessor,
			host: { protocolVersion: 1, serverVersion: "legacy", capabilities: [GENERATION_HANDOFF_CAPABILITY] },
			admission: undefined,
			socket: "/tmp/senpi-2856.sock",
			log: "/tmp/senpi-2856.log",
		});

		expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([[PREDECESSOR_PID, "SIGUSR1"]]);
	});

	it.each([
		["one that admits handoffs", [HANDOFF_ADMISSION_CAPABILITY]],
		["one with no handoff capability", []],
	])("never signals %s when it holds no grant", async (_label, capabilities) => {
		const predecessor = await owner();
		const kill = capturedKills();

		await requestPredecessorDrain({
			owner: predecessor,
			host: { protocolVersion: 1, serverVersion: "test", capabilities },
			admission: undefined,
			socket: "/tmp/senpi-2856.sock",
			log: "/tmp/senpi-2856.log",
		});

		expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
	});
});
