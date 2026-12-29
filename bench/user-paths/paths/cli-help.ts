import { sampleOmoCommand } from "../command-home.ts";
import type { PathDefinition } from "../path.ts";

const SECTIONS = ["Usage:", "Commands:", "Options:"] as const;

export const path: PathDefinition = {
	id: "cli-help",
	rank: 17,
	ranked: "CLI help and version",
	action: "Run omo --help: process start until the process has exited with the help text printed",
	run: (session) =>
		sampleOmoCommand(session, ["--help"], (output) => SECTIONS.every((section) => output.includes(section))),
};
