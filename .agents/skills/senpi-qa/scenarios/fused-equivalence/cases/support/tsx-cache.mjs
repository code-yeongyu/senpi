import { existsSync, rmSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";

// tsx 4.23.16 separates the transform cache used by E19's tsImport from the CLI's IPC directory.
// Either one may belong to an earlier run, so determine ownership before loading tsx.
export function ownTsxCache() {
	const uid = process.geteuid?.() ?? userInfo().username;
	const owned = [join(tmpdir(), `tsx-${uid}`), join(tmpdir(), `tsx-cache-${uid}`)].filter((dir) => !existsSync(dir));
	return () => {
		for (const dir of owned) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
	};
}
