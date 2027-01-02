/**
 * A process that runs one session must not switch onto a session another live process runs: both would write its file.
 * Every start asked already; `switch_session` and an extension's `switchSession` didn't (senpi#10053). Real processes.
 */
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSwitchFixture, type SwitchFixture } from "./10053-switch-fixture.ts";

let fixture: SwitchFixture;

beforeEach(async () => {
	fixture = await createSwitchFixture("10053-");
});

afterEach(async () => {
	await fixture.dispose();
});

it("refuses switch_session while another process runs the session, changes nothing, and switches once it has ended", async () => {
	const holder = await fixture.running();
	const before = await readFile(fixture.file, "utf8");
	const other = fixture.rpc("--no-session");

	expect(await other.switchTo()).toMatchObject({
		success: false,
		errorCode: "session_held",
		errorData: { holders: [{ pid: holder.child.pid }] },
	});
	expect(await readFile(fixture.file, "utf8")).toBe(before);
	expect(await other.client.request({ type: "get_state" })).not.toMatchObject({ data: { sessionFile: fixture.file } });

	await holder.end();
	expect(await other.switchTo()).toMatchObject({ success: true, data: { cancelled: false } });
});

it("refuses an extension's switchSession, in RPC and in print mode", async () => {
	await fixture.running();
	const other = fixture.rpc("--no-session");
	const told = other.client.wait(
		(record) => record.type === "extension_ui_request" && String(record.message).startsWith("SWITCH="),
	);
	await other.client.request({ type: "prompt", message: `/go ${fixture.file}` });
	expect((await told).message).toBe("SWITCH=SessionHeldError");

	const print = fixture.senpi("--no-session", "-p", `/go ${fixture.file}`);
	print.child.stdin.end();
	await print.closed;
	expect(print.stderr()).toContain("SWITCH=SessionHeldError");
});

it("gives the session to one of two processes that switch onto it at the same moment", async () => {
	const both = [fixture.rpc("--no-session"), fixture.rpc("--no-session")];
	for (const { client } of both) await client.request({ type: "get_state" });
	const answers = await Promise.all(both.map(({ switchTo }) => switchTo()));

	expect(answers.filter((answer) => answer.success)).toHaveLength(1);
	expect(answers.find((answer) => !answer.success)).toMatchObject({ errorCode: "session_held" });
});
