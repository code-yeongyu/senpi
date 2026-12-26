/**
 * senpi#9528: only a run cut under the drain's hold continues at the next open (senpi#8500), and a caller may end the
 * host as soon as `stop --drain` answered (a desktop app that quits). So the answer comes after the holds are on disk.
 */
import { readFile } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { stopHost } from "../../../src/modes/rpc/host-stop.ts";
import { HeldAnthropicModel, JsonlPeer, openedSessionId } from "../../helpers/rpc-generation-support.ts";
import { endpointScratch, realHost, sweepEndpointScratches, tracked } from "../../helpers/rpc-host-endpoint-scratch.ts";

afterEach(sweepEndpointScratches, 60_000);

it("a drain answers once the session whose turn runs is held", async () => {
	const model = await HeldAnthropicModel.start();
	tracked.models.push(model);
	const qa = endpointScratch("drain-holds", model.origin);
	const socket = qa.legacy;
	await realHost(qa, socket);
	const peer = await JsonlPeer.connect(socket);
	tracked.peers.push(peer);
	const opened = await peer.request({ id: "open", type: "open_session", cwd: qa.cwd, retain_on_disconnect: true });
	const { sessionFile } = (opened.data as { state: { sessionFile: string } }).state;
	await peer.request({ id: "turn", type: "prompt", sessionId: openedSessionId(opened), message: "hold this turn" });
	await model.requested;

	expect(await stopHost({ socket, agentDir: qa.agentDir, drain: true })).toMatchObject({ action: "drained" });

	const holds = (await readFile(sessionFile, "utf8"))
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { customType?: string; data?: { op?: string; key?: string } })
		.filter((entry) => entry.customType === "session-hold");
	expect(holds.map(({ data }) => `${data?.op} ${data?.key}`)).toEqual(["add host-drain"]);
});
