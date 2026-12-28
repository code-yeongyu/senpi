// senpi#8586: replacing an unresponsive generation inherits its isolation from the launch profile it recorded, and a
// generation that recorded none is refused rather than replaced on a guess. A real host always records its profile, so
// the missing case is driven at the replacement's boundary with a launch that must never run.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHostDaemonPaths } from "../../src/modes/rpc/host-daemon-paths.ts";
import type { RegisteredHost } from "../../src/modes/rpc/host-daemon-registration.ts";
import { HostEnsureRefusedError, type HostProtocolInfo } from "../../src/modes/rpc/host-decision.ts";
import { replaceUnresponsiveGeneration } from "../../src/modes/rpc/host-ensure-handoff.ts";

const dirs: string[] = [];
afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("replacing an unresponsive generation that recorded no launch profile (senpi#8586)", () => {
	it("is refused launch_profile_unknown and launches no successor", async () => {
		const root = await mkdtemp(join(tmpdir(), "h8586-noprofile-"));
		dirs.push(root);
		const socket = join(root, "host.sock");
		const paths = createHostDaemonPaths({ socket, agentDir: root });
		const protocol: HostProtocolInfo = {
			protocolVersion: 1,
			serverVersion: "test",
			capabilities: ["generation_handoff"],
			instanceId: "dead",
			lifecycle: "unresponsive",
			unresponsive: { since: new Date(0).toISOString(), last_answered_at: null },
		};
		const registered: RegisteredHost = {
			record: { pid: process.pid, processStartTime: null },
			instanceId: "dead",
			generation: 1,
		};
		let launched = 0;

		const replaced = replaceUnresponsiveGeneration(
			paths,
			socket,
			{
				socket,
				agentDir: root,
				hostArgs: [],
				_test: {
					launch: () => {
						launched += 1;
						throw new Error("a successor was launched for a generation with no recorded profile");
					},
				},
			},
			protocol,
			registered,
		);

		await expect(replaced).rejects.toBeInstanceOf(HostEnsureRefusedError);
		await expect(replaced).rejects.toMatchObject({ reason: "launch_profile_unknown" });
		expect(launched).toBe(0);
	});
});
