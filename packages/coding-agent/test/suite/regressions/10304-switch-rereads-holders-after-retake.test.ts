/**
 * senpi#10304: a process that lost the start claim and retakes it must read the holder records again under that claim. A
 * start that published its holder record and dropped its claim between the two reads of `liveSessionHolders` must
 * refuse the switch with SessionHeldError naming it, and the retaken claim must be released. Real processes.
 */
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { foreignSessionHolders } from "../../../src/core/foreign-session-holders.ts";
import { createSwitchFixture, type SwitchFixture } from "./10053-switch-fixture.ts";
import { placeHolderGate, passHolderGate, sessionHoldersDir } from "./10304-holder-gate-support.ts";
import { type CliStart, cliStart } from "./5988-start-support.ts";

let fixture: SwitchFixture;
const started: CliStart[] = [];

beforeEach(async () => {
	fixture = await createSwitchFixture("10304-switch-");
});

afterEach(async () => {
	for (const start of started.splice(0)) await start[Symbol.asyncDispose]();
	await fixture.dispose();
});

it.skipIf(process.platform === "win32")(
	"refuses a switch whose retaken claim finds the holder that published and dropped its claim mid-read",
	async () => {
		const first = cliStart({ root: fixture.root, file: fixture.file, id: fixture.id });
		started.push(first);
		expect(await first.next()).toMatchObject({ step: "admitted", pid: first.child.pid });

		const gate = await placeHolderGate(fixture.file, fixture.id);
		const other = fixture.rpc("--no-session");
		await other.client.request({ type: "get_state" });
		const switching = other.switchTo();

		await passHolderGate(gate, async () => {
			first.go();
			expect(await first.next()).toMatchObject({ step: "holding", pid: first.child.pid });
		});

		expect(await switching).toMatchObject({
			success: false,
			errorCode: "session_held",
			errorData: { holders: [{ pid: first.child.pid }] },
		});
		expect(await other.client.request({ type: "get_state" })).not.toMatchObject({
			data: { sessionFile: fixture.file },
		});
		expect((await foreignSessionHolders(fixture.file, fixture.id)).map(({ pid }) => pid)).toEqual([first.child.pid]);
		await expect(stat(join(sessionHoldersDir(fixture.file, fixture.id), "start.claim"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	},
);
