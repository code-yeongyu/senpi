import { holdSessionFile } from "../../../src/core/session-holders.ts";

const [file, id, socket, instance] = process.argv.slice(2);
const hold = await holdSessionFile(file, id, {
	expectExisting: true,
	holderEndpoint: { host_socket: socket, host_instance: instance },
});
process.stdin.once("data", () => {
	hold.release();
	process.exit(0);
});
process.stdout.write("HELD\n");
