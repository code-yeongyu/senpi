import { parseSupervisorArgs, runHostSupervisor } from "../../src/modes/rpc/host-lifecycle.ts";
import { createServer } from "node:net";
import { mock } from "node:test";
import { handoffGraceMs } from "../../src/modes/rpc/host-lifecycle-policy.ts";

// Start the real supervisor normally. Only its drain runs on a clock driven by the attached test client.
const socket = process.argv[2];
const launch = parseSupervisorArgs(process.argv.slice(3));
if (!socket || !launch) throw new Error("missing clock socket or supervisor arguments");
const server = createServer((peer) => {
	server.close();
	mock.timers.enable({ apis: ["setTimeout"] });
	peer.once("data", () => {
		mock.timers.tick(handoffGraceMs(process.env));
		peer.end();
	});
	peer.write("ready");
});
server.listen(socket);
await runHostSupervisor(launch);
