/**
 * senpi#10304: a start through `cli/session-opening.ts` that lost the start claim and retakes it must read the holder
 * records again under that claim. A start that published its holder record and dropped its claim between the two reads
 * of `liveSessionHolders` must be refused, and the retaken claim must be released. Real processes.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { admitStartupSession, SESSION_HELD_EXIT_CODE } from "../../../src/cli/session-opening.ts";
import { foreignSessionHolders } from "../../../src/core/foreign-session-holders.ts";
import { dropStartClaim } from "../../../src/core/session-start-claim.ts";
import { placeHolderGate, passHolderGate, sessionHoldersDir } from "./10304-holder-gate-support.ts";
import { type CliStart, cliStart } from "./5988-start-support.ts";

let root: string;
let file: string;
let id: string;
const started: CliStart[] = [];

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "10304-start-"));
	id = randomUUID();
	file = join(root, "shared.jsonl");
	await writeFile(
		file,
		`${JSON.stringify({ type: "session", version: 3, id, cwd: root, timestamp: new Date(0).toISOString() })}\n`,
	);
});

afterEach(async () => {
	await dropStartClaim(id);
	for (const start of started.splice(0)) await start[Symbol.asyncDispose]();
	await rm(root, { recursive: true, force: true });
});

function start(): CliStart {
	const one = cliStart({ root, file, id });
	started.push(one);
	return one;
}

it.skipIf(process.platform === "win32")(
	"refuses a start whose retaken claim finds the holder that published and dropped its claim mid-read",
	async () => {
		const first = start();
		expect(await first.next()).toMatchObject({ step: "admitted", pid: first.child.pid });

		const gate = await placeHolderGate(file, id);
		const second = start();

		await passHolderGate(gate, async () => {
			first.go();
			expect(await first.next()).toMatchObject({ step: "holding", pid: first.child.pid });
		});

		expect(await second.next()).toBeUndefined();
		expect(await second.exited).toBe(SESSION_HELD_EXIT_CODE);
		expect((await foreignSessionHolders(file, id)).map(({ pid }) => pid)).toEqual([first.child.pid]);
		await expect(stat(join(sessionHoldersDir(file, id), "start.claim"))).rejects.toMatchObject({
			code: "ENOENT",
		});
	},
);

it("reads the holders once for an ordinary start that never lost the claim", async () => {
	let reads = 0;
	const result = await admitStartupSession(file, {
		canAsk: false,
		confirm: async () => false,
		err: () => {},
		lookup: async () => {
			reads += 1;
			return { holders: [] };
		},
	});

	expect(result).toBe("open");
	expect(reads).toBe(1);
});
