import { accessSync, chmodSync, constants, mkdirSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { builtinExtensions } from "../../../src/core/extensions/builtin/index.ts";
import { createHarness, type Harness } from "../harness.ts";
import { createMovedLayout, type MovedLayout, runTool } from "../moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#9424: a command may name a folder this user cannot enter, for sudo for example. When another user
// closed it, the folder's own place decides; one the user closed himself refuses. Real permissions of the machine, so
// this says nothing for root, which may enter everything.
const guard = builtinExtensions.find((entry) => entry.id === "moved-path-guard");
const uid = process.getuid?.();
const isClosedByOther = (dir: string): boolean => {
	try {
		if (statSync(dir).uid === uid) return false;
	} catch {
		return false;
	}
	try {
		accessSync(dir, constants.X_OK);
		return false;
	} catch {
		return true;
	}
};
const CLOSED = ["/root", "/var/root", "/etc/ssl/private", "/var/lib/docker"].filter(isClosedByOther);

describe.skipIf(uid === undefined || uid === 0)("moved-path-guard and folders this user may not enter (#9424)", () => {
	const layouts: MovedLayout[] = [];
	const harnesses: Harness[] = [];
	const locked: string[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		for (const dir of locked.splice(0)) chmodSync(dir, 0o700);
		while (layouts.length > 0) layouts.pop()?.cleanup();
	});

	async function setup() {
		if (!guard) throw new Error("moved-path-guard is not registered");
		const layout = createMovedLayout();
		layouts.push(layout);
		const project = join(layout.home, "code");
		mkdirSync(project);
		const harness = await createHarness({
			cwd: project,
			extensionFactories: [guard.factory],
			initialActiveToolNames: ["bash"],
		});
		harnesses.push(harness);
		await harness.session.bindExtensions({});
		return { layout, project, run: (path: string) => runTool(harness, "bash", { command: `: ${path}` }) };
	}
	const close = (dir: string): void => {
		mkdirSync(dir, { recursive: true });
		chmodSync(dir, 0);
		locked.push(dir);
	};

	it("finds a folder of another user to test with", () => {
		expect(CLOSED.length).toBeGreaterThan(0);
	});

	it.each(CLOSED)("allows a path in %s", async (dir) => {
		const { run } = await setup();

		expect((await run(join(dir, "x"))).outcome).toBe("ok");
		expect((await run(join(dir, "a", "b", "c"))).outcome).toBe("ok");
	});

	it("refuses a path in a folder the user closed himself", async () => {
		const { project, run } = await setup();
		close(join(project, "locked"));

		const result = await run(join(project, "locked", "a", "b"));

		expect(result.outcome).toBe("blocked");
		expect(result.text).toContain("EACCES");
	});

	it("refuses a closed folder in the old folder, also through a link", async () => {
		const { layout, project, run } = await setup();
		close(join(layout.oldWorktree, "locked"));
		symlinkSync(layout.oldWorktree, join(project, "out"));

		expect((await run(join(layout.oldWorktree, "locked", "a"))).outcome).toBe("blocked");
		expect((await run(join(project, "out", "locked", "a"))).outcome).toBe("blocked");
	});
});
