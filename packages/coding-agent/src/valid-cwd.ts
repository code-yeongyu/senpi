import { homedir } from "node:os";
import { takeWorkFolder } from "./start-folder.ts";

// A shell whose working directory was deleted (a removed worktree or checkout) still starts this
// process: Node boots with the stale handle and only throws `uv_cwd` when something evaluates
// process.cwd(). The bundled agent SDK does that during module evaluation, before any user code
// can recover, so the guard must run before every other import - keep it dependency-free.
// A process that was started in our own folder moves to its working folder here, with the same way out.
try {
	process.cwd();
	const work = takeWorkFolder();
	if (work !== undefined) process.chdir(work);
} catch {
	const fallback = homedir();
	process.chdir(fallback);
	console.error(`the current working directory no longer exists or can't be entered; continuing from ${fallback}`);
}
