import { sampleOmoCommand } from "../command-home.ts";
import type { PathDefinition } from "../path.ts";

const VERSION = /^omo \d+\.\d+\.\d+\S* \(engine: senpi \S+(?:; scheme \S+)?\)\n$/;

export const path: PathDefinition = {
	id: "cli-version",
	rank: 17,
	ranked: "CLI help and version",
	action: "Run omo --version: process start until the process has exited with the version printed",
	run: (session) => sampleOmoCommand(session, ["--version"], (output) => VERSION.test(output)),
};
