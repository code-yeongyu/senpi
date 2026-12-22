// senpi#9422: the process the supervisor spawns must be the host itself, never a copy of the CLI that waits for one.
import { posix } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BunRuntimeOptions } from "../../../src/bun-runtime.ts";
import { resolveHostChildRuntime } from "../../../src/modes/rpc/host-child-runtime.ts";
import { hostChildEnvironment, resolveHostChildLaunch } from "../../../src/modes/rpc/host-lifecycle-launch.ts";
import { ISOLATED_CHILD_ENV } from "../../../src/utils/runtime-exec-argv.ts";

const ENTRY = "/srv/app/node_modules/@code-yeongyu/senpi/dist/bundle/cli.js";
const BUN = "/home/user/.bun/bin/bun";
const originalExecArgv = process.execArgv;
afterEach(() => {
	process.execArgv = originalExecArgv;
});

function world(over: { env?: NodeJS.ProcessEnv; bun?: string; inspector?: boolean; onBun?: boolean } = {}) {
	const options: BunRuntimeOptions = {
		env: over.env ?? {},
		homedir: "/home/user",
		platform: "linux",
		exists: (path) => posix.normalize(path) === BUN && over.bun !== undefined,
		realpath: (path) => path,
		bunVersion: () => over.bun,
	};
	return {
		versions: over.onBun ? { node: "24.0.0", bun: "1.5.0" } : { node: "24.0.0" },
		hasInheritedInspectorOption: over.inspector ?? false,
		options,
	};
}

describe("host child runtime (senpi#9422)", () => {
	it("starts the child on Bun at once where the CLI entry would hand itself over", () => {
		expect(resolveHostChildRuntime(ENTRY, true, world({ bun: "1.5.0" }), ["--trace-warnings"])).toEqual({
			bunPath: BUN,
			marked: false,
		});
	});

	it("marks a child on Bun that takes flags from BUN_OPTIONS", () => {
		const input = world({ bun: "1.5.0", env: { BUN_OPTIONS: "--smol" } });
		expect(resolveHostChildRuntime(ENTRY, true, input, [])).toEqual({ bunPath: BUN, marked: true });
	});

	it.each([
		{ name: "already on Bun", input: world({ bun: "1.5.0", onBun: true }) },
		{ name: "pinned to Node", input: world({ bun: "1.5.0", env: { SENPI_RUNTIME: "node" } }) },
		{ name: "without a Bun", input: world() },
		{ name: "with a Bun that is too old", input: world({ bun: "1.3.0" }) },
	])("keeps the supervisor's runtime $name", ({ input }) => {
		expect(resolveHostChildRuntime(ENTRY, true, input, [])).toEqual({ marked: false });
		expect(resolveHostChildRuntime(ENTRY, true, input, ["--smol"])).toEqual({ marked: true });
	});

	it("leaves an inherited Inspector option to the entry's own relaunch", () => {
		expect(resolveHostChildRuntime(ENTRY, true, world({ bun: "1.5.0", inspector: true }), ["--inspect"])).toEqual({
			marked: false,
		});
	});

	it("keeps the runtime of an unbundled entry, which never changes it", () => {
		expect(resolveHostChildRuntime(ENTRY, false, world({ bun: "1.5.0" }), [])).toEqual({ marked: false });
	});

	it("drops this runtime's flags on the way to Bun and keeps them otherwise", () => {
		process.execArgv = ["--max-old-space-size=512"];
		const launch = { socket: "public.sock", hostArgs: [] };
		const onBun = resolveHostChildLaunch(launch, "internal.sock", false, BUN);
		expect(onBun.command).toBe(BUN);
		expect(onBun.args).not.toContain("--max-old-space-size=512");
		const same = resolveHostChildLaunch(launch, "internal.sock", false);
		expect(same.command).toBe(process.execPath);
		expect(same.args[0]).toBe("--max-old-space-size=512");
	});

	it.each([
		{ runtime: { marked: true }, marker: "1" },
		{ runtime: { marked: false }, marker: process.env[ISOLATED_CHILD_ENV] },
		{ runtime: undefined, marker: process.env[ISOLATED_CHILD_ENV] },
	])("marks only a child that must not start a second copy ($runtime)", ({ runtime, marker }) => {
		const env = hostChildEnvironment(
			{
				launch: { socket: "public.sock", hostArgs: [] },
				internalSocket: "internal.sock",
				internal: { secretPath: "internal.sock.secret" },
				daemonDir: "daemon",
				instanceId: "instance",
				cleanupPaths: [],
				publicSocket: "public.sock",
				trustHandOff: {},
				...(runtime === undefined ? {} : { runtime }),
			},
			undefined,
		);
		expect(env[ISOLATED_CHILD_ENV]).toBe(marker);
	});
});
