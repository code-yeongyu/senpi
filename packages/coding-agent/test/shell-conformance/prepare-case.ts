import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ConformanceCase } from "./cases.ts";

/** Writes the files a case needs into its directory and returns its environment. */
export async function prepareCase(cwd: string, c: ConformanceCase): Promise<NodeJS.ProcessEnv> {
	const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C.UTF-8", BASH_ENV: undefined, MSYS2_ARG_CONV_EXCL: "*" };
	if (env.SENPI_SHELL_CONFORMANCE_LEG === "git-free" && env.SENPI_SHELL_CONFORMANCE_PATH) {
		for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH") delete env[key];
		env.PATH = env.SENPI_SHELL_CONFORMANCE_PATH;
	}
	if (c.id === "C11") {
		env.BASH_ENV = join(cwd, "env.sh").replaceAll("\\", "/");
		await writeFile(env.BASH_ENV, "from_env(){ echo sourced; }\n");
	}
	if (c.id === "W04") {
		await writeFile(join(cwd, "args.cmd"), `@"${process.execPath}" "%~dp0args.cjs" %*\r\n`);
		await writeFile(join(cwd, "args.cjs"), "for (const arg of process.argv.slice(2)) console.log(arg);\n");
	}
	if (c.id === "W05") env.HOME = "C:/Windows";
	if (c.id === "W03")
		for (const [name, newline] of [
			["crlf.txt", "\r\n"],
			["lf.txt", "\n"],
		])
			await writeFile(join(cwd, name), ["1", '"2"', "3", ""].join(newline));
	if (c.id === "W07") {
		const path = env.PATH ?? env.Path;
		for (const key of Object.keys(env))
			if (["PATH", "HOME", "TMP", "TMPDIR", "TEMP"].includes(key.toUpperCase())) delete env[key];
		env.Path = path;
		env.USERPROFILE = "C:/Windows";
		env.TEMP = cwd;
	}
	if (c.id === "W13") await writeFile(join(cwd, "help.cmd"), "@timeout /?\r\n");
	if (c.id === "W17")
		await writeFile(join(cwd, "wait.cmd"), "@echo off\r\ntimeout 1 >nul\r\necho rc=%errorlevel%\r\n");
	if (c.id === "W15") {
		await mkdir(join(cwd, "bin"));
		await writeFile(join(cwd, "s.sh"), "echo script\n");
		await writeFile(join(cwd, "bin", "via-path.sh"), 'echo "$0:$*"\n');
		await writeFile(join(cwd, "x.sh"), "#!/bin/bash\necho lf\n");
		await writeFile(join(cwd, "crlf.sh"), "#!/bin/bash\r\necho crlf\n");
		env.ABS_SCRIPT = join(cwd, "s.sh").replaceAll("\\", "/");
		env.PATH = `${join(cwd, "bin")};${env.PATH ?? env.Path}`;
	}
	return env;
}
