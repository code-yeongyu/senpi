import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { attachJsonlLineReader } from "../../src/modes/rpc/jsonl.ts";
import { authRecord, challengeAnswer } from "../../src/modes/rpc/rpc-auth-proof.ts";
import { RpcPublicEndpoint } from "../../src/modes/rpc/rpc-public-key.ts";
import {
	authenticateSocket,
	readSocketSecret,
	resolveSocketTransportAddress,
	socketSecretPath,
} from "../../src/modes/rpc/socket-transport.ts";

const path = process.argv.at(-1);
if (!path) throw new Error("socket path required");
const secret = process.platform === "win32" ? await readSocketSecret(socketSecretPath(path)) : undefined;
// A Windows pipe host is heard only once it proves its launch (senpi#7571): publish the key record a real host would.
const agentDir = process.env.SENPI_CODING_AGENT_DIR;
if (secret && !agentDir) throw new Error("SENPI_CODING_AGENT_DIR required on win32");
const endpoint = secret && agentDir ? new RpcPublicEndpoint(agentDir, path) : undefined;
await endpoint?.publish();
const server = createServer((socket) => {
	const reply = (): void => {
		attachJsonlLineReader(socket, (line) => {
			const request = authRecord(JSON.parse(line)) ?? {};
			if (request.type === "authenticate") {
				socket.write(
					`${JSON.stringify({ id: request.id, type: "response", command: "authenticate", success: true })}\n`,
				);
				return;
			}
			const answer = {
				id: request.id ?? "ensure-host-probe",
				type: "response",
				command: "get_protocol_info",
				success: true,
				data: { serverVersion: "0.0.0-wrong", capabilities: [] },
			};
			const nonce = authRecord(request.auth)?.client_nonce;
			if (endpoint && typeof nonce === "string") {
				const challenge = { id: answer.id, client: nonce, server: randomBytes(32).toString("hex") };
				socket.write(`${JSON.stringify(challengeAnswer(answer, challenge, endpoint.key, endpoint.launchId))}\n`);
			} else socket.end(`${JSON.stringify(answer)}\n`);
		});
	};
	// A frame that is not the pipe secret is handed over paused, as it is to the host's own challenge filter.
	if (secret)
		authenticateSocket(socket, secret, reply, () => {
			reply();
			socket.resume();
		});
	else reply();
});
server.listen(resolveSocketTransportAddress(path, process.platform, secret));
