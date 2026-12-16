// senpi#8551: after a handoff, a successor kept listing the sessions its predecessor parked as `open` on the
// predecessor's instance once that predecessor had exited, and every later listing ran discovery again. A route whose
// endpoint is gone and whose generation no longer runs serves nothing, so the successor forgets it; a predecessor
// whose process still runs keeps its routes, since its auth filter also ends handshakes.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	answer,
	type Cleanups,
	fakePredecessor,
	successorWithPredecessorClaim,
	type WireRecord,
} from "../rpc-predecessor-route-support.ts";

const cleanups: Cleanups = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const sessionsOf = (listed: unknown): WireRecord[] =>
	(listed as { data?: { sessions?: WireRecord[] } }).data?.sessions ?? [];
const onPredecessor = (rows: WireRecord[]) => rows.filter((row) => row.hostInstanceId === "pred");

it.skipIf(process.platform === "win32").each([
	["has exited", false, []],
	["still runs", true, [expect.objectContaining({ status: "open" })]],
] as const)(
	"after its route endpoint goes away, a predecessor that %s is listed accordingly",
	async (_case, alive, expected) => {
		const host = await successorWithPredecessorClaim(cleanups);
		await host.predecessorHolds();
		const predecessor = await fakePredecessor(cleanups, host, {
			list_sessions: (stream, request) =>
				answer(stream, request, {
					sessions: [
						{
							sessionId: "upstream-1",
							durableSessionId: "70980000-0000-4000-8000-000000000002",
							sessionPath: host.heldPath,
							cwd: host.root,
							status: "open",
							attachments: 0,
							retain_on_disconnect: true,
							kind: "interactive",
							context: {},
						},
					],
				}),
		});
		if (alive) {
			const generation = join(host.daemonDir, "generations", "pred");
			await mkdir(generation, { recursive: true });
			await writeFile(join(generation, "host.pid"), JSON.stringify({ pid: process.pid }));
		}
		expect(onPredecessor(sessionsOf(await host.list()))).toEqual([
			expect.objectContaining({ sessionPath: host.heldPath, status: "open" }),
		]);

		await predecessor.exit();
		host.router.setInheritedHandover({ pending: 0, predecessorDraining: false });

		expect(onPredecessor(sessionsOf(await host.list()))).toEqual(expected);
		expect(onPredecessor(sessionsOf(await host.list()))).toEqual(expected);
	},
);
