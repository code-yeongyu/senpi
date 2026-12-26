import { closeSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MachineOpError } from "../src/errors.ts";
import { createLookupHelper } from "../src/files/lookup-helper.ts";

// A name of the asking process is resolved by that process.
describe.skipIf(process.platform !== "linux")("lookup helper and names of the asking process", () => {
	const cleanups: (() => void)[] = [];
	afterEach(() => {
		for (const cleanup of cleanups.splice(0).reverse()) cleanup();
	});

	it("gives no answer for them, directly or through a link, and answers other paths", async () => {
		const directory = realpathSync(mkdtempSync(join(tmpdir(), "own-process-")));
		cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
		const file = join(directory, "file");
		writeFileSync(file, "");
		const descriptor = openSync(file, "r");
		cleanups.push(() => closeSync(descriptor));
		symlinkSync(`/proc/self/fd/${descriptor}`, join(directory, "link"));
		const helper = createLookupHelper();
		cleanups.push(helper.use());
		const ask = (path: string) => helper.ask("canonical", path, 0, () => false);

		for (const path of [
			`/proc/self/fd/${descriptor}`,
			`/proc/thread-self/fd/${descriptor}`,
			`/dev/fd/${descriptor}`,
			join(directory, "link"),
		])
			await expect(ask(path), path).rejects.toBeInstanceOf(MachineOpError);

		await expect(ask(file)).resolves.toBe(file);
	});
});
