import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { endpointScratch, realHost, sweepEndpointScratches, tracked } from "../../helpers/rpc-host-endpoint-scratch.ts";
import { HeldAnthropicModel, JsonlPeer, openedSessionId } from "../../helpers/rpc-generation-support.ts";
import { probeSandboxHost } from "../../helpers/rpc-sandbox-host.ts";
import { runHostCli } from "../host-cli-support.ts";

afterEach(sweepEndpointScratches);

// senpi#10021: a host verdict isn't a failed probe. Keep its wire bytes, including the final newline.
it.skipIf(process.platform === "win32")(
	"keeps the exact conditional refusal while the model is answering",
	async () => {
		const model = await HeldAnthropicModel.start();
		tracked.models.push(model);
		const qa = endpointScratch("busy", model.origin);
		const socket = qa.legacy;
		await realHost(qa, socket);
		const host = await probeSandboxHost(qa, { socket });
		if (!host?.instanceId) throw new Error("Host did not publish its generation");
		const peer = await JsonlPeer.connect(socket);
		tracked.peers.push(peer);
		const sessionId = openedSessionId(
			await peer.request({
				id: "open",
				type: "open_session",
				cwd: qa.cwd,
				sessionPath: join(qa.sessionDir, "busy.jsonl"),
				kind: "worker",
			}),
		);
		await peer.request({ id: "prompt", type: "prompt", sessionId, message: "hold the response" });
		await model.requested;
		const result = await runHostCli({ ...qa, socket, specDir: qa.cwd, ownedPids: new Set() }, [
			"stop",
			"--drain",
			"--instance",
			host.instanceId,
			"--if-idle",
		]);
		expect(result.exitCode).toBe(3);
		expect(result.stdout).toBe('{"action":"refuse","reason":"host_busy"}\n');
		expect(result.stderr).toBe("");
		model.release();
	},
);
