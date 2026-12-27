import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CommandHome } from "../command-home.ts";
import { BenchError } from "../errors.ts";
import { property } from "../json.ts";
import type { Measurement, PathDefinition, PathTarget } from "../path.ts";
import { shows } from "../steps.ts";

const RULE = "Always answer in whole sentences.";
const PROJECT = {
	".git/HEAD": "ref: refs/heads/main\n",
	".omo/rules/answers.md": `---\nalwaysApply: true\n---\n${RULE}\n`,
	"package.json": '{ "name": "small-project", "type": "module" }\n',
	"src/index.ts": "export const answer = 42;\n",
} as const;
const IMPORTED = "plugin imported";
const STARTED = "plugin started with task tool: function";

/** What OpenCode does with a plugin: import it, then call it with a client and the project. */
const loadPlugin = (omoRoot: string): string => `
const { default: plugin } = await import(${JSON.stringify(join(omoRoot, "dist/index.js"))});
console.log(${JSON.stringify(IMPORTED)});
const { createOpencodeClient } = await import(${JSON.stringify(join(omoRoot, "node_modules/@opencode-ai/sdk/dist/index.js"))});
const directory = process.cwd();
const hooks = await plugin.server({
	client: createOpencodeClient({ directory }),
	project: { id: "small-project", worktree: directory, time: { created: Date.now() } },
	directory,
	worktree: directory,
	serverUrl: new URL("http://localhost"),
	$: Bun.$,
}, {});
console.log("plugin started with task tool:", typeof hooks.tool?.task?.execute);
`;

async function openProject(target: PathTarget): Promise<CommandHome> {
	const home = await CommandHome.open({ target });
	for (const [name, text] of Object.entries(PROJECT)) {
		const file = join(home.cwd, name);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, text);
	}
	return home;
}

async function startPlugin(target: PathTarget): Promise<Measurement> {
	await using home = await openProject(target);
	const command = [process.execPath, "-e", loadPlugin(home.omoRoot)];
	{
		await using first = home.start(command);
		await first.waitFor("the plugin's first start", shows(STARTED));
	}
	const terminal = home.start(command);
	const importedAt = await terminal.waitFor("the imported plugin", shows(IMPORTED));
	const startedAt = await terminal.waitFor("the started plugin", shows(STARTED));
	return terminal.measure(terminal.start, [startedAt - terminal.startedAt], {
		importedMs: [importedAt - terminal.startedAt],
	});
}

/** The command omo registers in Codex, as Codex passes it to a shell. */
function hookCommand(pluginRoot: string): readonly string[] {
	const file = join(pluginRoot, "hooks/session-start-loading-project-rules.json");
	const manifest: unknown = JSON.parse(readFileSync(file, "utf8"));
	const command = ["hooks", "SessionStart", "0", "hooks", "0", "command"].reduce(property, manifest);
	if (typeof command !== "string") throw new BenchError(`no command in ${file}`);
	return ["/bin/sh", "-c", command.replaceAll(/\$\{PLUGIN_ROOT\}/g, () => pluginRoot)];
}

async function runHook(target: PathTarget): Promise<Measurement> {
	await using home = await openProject(target);
	const command = hookCommand(join(home.omoRoot, "packages/omo-codex/plugin"));
	const input = JSON.stringify({
		session_id: "user-path",
		transcript_path: null,
		cwd: home.cwd,
		hook_event_name: "SessionStart",
		model: "gpt-6",
		permission_mode: "default",
		source: "startup",
	});
	await home.run(command, input);
	const { output, measured } = await home.run(command, input);
	if (!output.includes(RULE)) throw new BenchError(`the hook did not return the project's rule but ${output}`);
	return measured;
}

export const path: PathDefinition = {
	id: "plugin-init",
	rank: 18,
	ranked: "OpenCode and Codex plugin init and hooks",
	action:
		"Start omo inside another harness, for the second time in the same home. opencode-plugin: start of a Bun process that imports the plugin until its hooks are back. codex-session-start-hook: start of the registered hook command until it has exited with the project's rule",
	async run(session) {
		const target = session.target;
		await session.sample({ variant: "opencode-plugin" }, () => startPlugin(target));
		await session.sample({ variant: "codex-session-start-hook" }, () => runHook(target));
	},
};
