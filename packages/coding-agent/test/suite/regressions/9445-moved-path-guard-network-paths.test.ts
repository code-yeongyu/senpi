import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { lookUpHosts } from "@code-yeongyu/senpi-machine-ops";
import { afterEach, describe, expect, it } from "vitest";
import { builtinExtensions } from "../../../src/core/extensions/builtin/index.ts";
import { createHarness, type Harness } from "../harness.ts";
import { createMovedLayout, type MovedLayout, runTool } from "../moved-path-guard-fixtures.ts";

// code-yeongyu/senpi#9445: a Windows network path can name this computer's own disks past the guard.
const NEVER = "setInterval(() => {}, 1000);";
/** The installed Bun, which runs the lookup program in the released binary; empty when there is none. */
const bun = spawnSync("bun", ["-p", "process.execPath"], { encoding: "utf8" }).stdout?.trim() ?? "";

const guard = builtinExtensions.find((entry) => entry.id === "moved-path-guard");

describe("moved-path-guard while names are looked up (#9445)", () => {
	const layouts: MovedLayout[] = [];
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
		while (layouts.length > 0) layouts.pop()?.cleanup();
	});

	async function setup(layoutOptions: Parameters<typeof createMovedLayout>[0] = {}) {
		if (!guard) throw new Error("moved-path-guard is not registered");
		const layout = createMovedLayout(layoutOptions);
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
		return { layout, project, run: (path: string) => runTool(harness, "bash", { command: `: '${path}'` }) };
	}

	it("still checks other commands and reads files while five lookups hang", async () => {
		const { project, run } = await setup();
		// The lookups hang until the test ends them, so a slow computer can't let them finish first.
		const release: (() => void)[] = [];
		const five = [1, 2, 3, 4, 5].map((n) =>
			lookUpHosts([`silent-${n}`], {
				deadlineMs: 60_000,
				program: NEVER,
				onSpawn: (child) => release.push(() => child.kill("SIGKILL")),
			}),
		);
		let over = false;
		void Promise.race(five).then(() => {
			over = true;
		});

		expect((await run(join(project, "x"))).outcome).toBe("ok");
		expect(await readFile(import.meta.filename, "utf8")).toContain("#9445");
		expect(over).toBe(false);

		for (const end of release) end();
		expect((await Promise.all(five)).map((answers) => answers.size)).toEqual([0, 0, 0, 0, 0]);
	});

	it("ends a lookup that hangs at its deadline", async () => {
		const ended: Promise<unknown>[] = [];
		const answers = await lookUpHosts(["silent"], {
			deadlineMs: 100,
			program: NEVER,
			onSpawn: (child) => ended.push(new Promise((resolve) => child.once("exit", resolve))),
		});

		expect(answers.size).toBe(0);
		await Promise.all(ended);
	});

	it("looks names up as the system does", async () => {
		const answers = await lookUpHosts(["localhost", "no-such-host.invalid"], { deadlineMs: 5000 });

		expect(answers.get("localhost")).toHaveProperty("addresses");
		expect(answers.get("no-such-host.invalid")).toHaveProperty("code");
	});

	it.each([["this runtime", process.execPath], ...(bun === "" ? [] : [["Bun", bun]])])(
		"passes a name that reads like an option on as a name, under %s (#9463)",
		async (_runtime, execPath) => {
			const dir = mkdtempSync(join(tmpdir(), "senpi-host-name-"));
			const own = process.execPath;
			try {
				Object.defineProperty(process, "execPath", { value: execPath, configurable: true, writable: true });
				const marker = join(dir, "marker");
				const names = [`--eval=require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`, "-p", "plain"];

				const answers = await lookUpHosts(names, {
					deadlineMs: 5000,
					program:
						"for (const host of process.argv.slice(1)) console.log(JSON.stringify([host, { addresses: [] }]));",
				});

				expect(existsSync(marker), "the name was run as a program").toBe(false);
				expect([...answers.keys()]).toEqual(names);
			} finally {
				Object.defineProperty(process, "execPath", { value: own, configurable: true, writable: true });
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	describe.runIf(process.platform === "win32")("on Windows itself", () => {
		it.each(["localhost", "127.0.0.1", hostname()])(
			"refuses the old folder through %s, and the same through a link",
			async (host) => {
				const { layout, project, run } = await setup();
				const share = `\\\\${host}\\${layout.oldWorktree.replace(":", "$")}`;
				symlinkSync(share, join(project, "net"), "dir");

				expect((await run(join(layout.oldWorktree, "x"))).outcome).toBe("blocked");
				expect((await run(`${share}\\x`)).outcome).toBe("blocked");
				expect((await run(join(project, "net", "x"))).outcome).toBe("blocked");
			},
		);

		it.each(["localhost", "127.0.0.1", hostname()])(
			"lets the old folder pass through %s, and through a link, while no folder moved (#9463)",
			async (host) => {
				const { layout, project, run } = await setup({ breadcrumb: false });
				const share = `\\\\${host}\\${layout.oldRoot.replace(":", "$")}`;
				symlinkSync(share, join(project, "net"), "dir");

				expect((await run(`${share}\\x`)).outcome).toBe("ok");
				expect((await run(join(project, "net", "x"))).outcome).toBe("ok");
			},
		);

		it("allows a local path and a comment that only looks like a server, within the limit", async () => {
			const { project, run } = await setup();

			expect((await run(join(project, "x"))).outcome).toBe("ok");
			const started = performance.now();
			expect((await run("//foo/bar")).outcome).toBe("ok");
			expect(performance.now() - started).toBeLessThan(5000);
		});

		// The CI step adds the name to the hosts file; a test must not change that file on somebody's computer.
		it.runIf(process.env.SENPI_TEST_HOSTS_ALIAS)(
			"refuses an alias of this computer from the hosts file",
			async () => {
				const { run } = await setup();

				const result = await run(`\\\\${process.env.SENPI_TEST_HOSTS_ALIAS}\\share\\x`);

				expect(result.outcome).toBe("blocked");
				expect(result.text).toContain("is this computer");
			},
		);

		// The probe step points the runner's DNS at an address that does not answer, so `foo` gets no answer; a test must
		// not do that on somebody's computer (senpi#9463). The command is `//foo/bar` in both cases.
		describe.runIf(process.env.SENPI_TEST_DNS_SILENT)("against DNS that does not answer", () => {
			it("lets //foo/bar pass without a name lookup when no folder moved", async () => {
				const { run } = await setup({ breadcrumb: false });
				const started = performance.now();

				const result = await run("//foo/bar");
				process.stdout.write(
					`PROOF no-moved-folder outcome=${result.outcome} ms=${Math.round(performance.now() - started)}\n`,
				);

				expect(result.outcome).toBe("ok");
				expect(performance.now() - started).toBeLessThan(5000);
			});

			it("refuses //foo/bar when a folder moved and the name gets no answer", async () => {
				const { run } = await setup();
				const started = performance.now();

				const result = await run("//foo/bar");
				process.stdout.write(
					`PROOF moved-folder outcome=${result.outcome} ms=${Math.round(performance.now() - started)} text=${JSON.stringify(result.text)}\n`,
				);

				expect(result.outcome).toBe("blocked");
				expect(result.text).toContain("foo");
				expect(result.text).toMatch(/did not resolve within 5 seconds|failed with /);
			});
		});
	});
});
