import { existsSync } from "node:fs";
import { join } from "node:path";
import { type CommandHome, sampleOmoCommand } from "../command-home.ts";
import { BenchError } from "../errors.ts";
import type { PathDefinition } from "../path.ts";

const SECTIONS = ["Usage: oh-my-opencode", "Commands:", "Options:"] as const;

function opencodeCli(home: CommandHome): readonly string[] {
	const cli = join(home.omoRoot, "dist/cli/index.js");
	if (!existsSync(cli)) throw new BenchError(`no OpenCode edition CLI at ${cli}; build the omo checkout first`);
	return [process.execPath, cli];
}

export const path: PathDefinition = {
	id: "opencode-help",
	rank: 17,
	ranked: "CLI help and version",
	action:
		"Run the OpenCode edition CLI (dist/cli/index.js) with --help: process start until the process has exited with the help text printed",
	run: (session) =>
		sampleOmoCommand(session, ["--help"], (output) => SECTIONS.every((section) => output.includes(section)), opencodeCli),
};
