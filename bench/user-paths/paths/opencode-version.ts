import { existsSync } from "node:fs";
import { join } from "node:path";
import { type CommandHome, sampleOmoCommand } from "../command-home.ts";
import { BenchError } from "../errors.ts";
import type { PathDefinition } from "../path.ts";

const VERSION = /^\d+\.\d+\.\d+\S*\n$/;

function opencodeCli(home: CommandHome): readonly string[] {
	const cli = join(home.omoRoot, "dist/cli/index.js");
	if (!existsSync(cli)) throw new BenchError(`no OpenCode edition CLI at ${cli}; build the omo checkout first`);
	return [process.execPath, cli];
}

export const path: PathDefinition = {
	id: "opencode-version",
	rank: 17,
	ranked: "CLI help and version",
	action:
		"Run the OpenCode edition CLI (dist/cli/index.js) with --version: process start until the process has exited with the version printed",
	run: (session) =>
		sampleOmoCommand(session, ["--version"], (output) => VERSION.test(output), opencodeCli),
};
