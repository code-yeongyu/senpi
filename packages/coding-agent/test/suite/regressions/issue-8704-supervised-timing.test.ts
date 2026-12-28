import { spawn } from "node:child_process";
import { once } from "node:events";
import { expect, it } from "vitest";
import { HOST_DAEMON_DIR_ENV, HOST_INSTANCE_ID_ENV } from "../../../src/modes/rpc/host-identity-env.ts";

// Install the production decorator before loading timing, as in a supervised
// child. The parent controls when delivery starts, not how fast Node starts.
async function supervised(closeReader: boolean) {
	const prefix = new URL("../../../src/modes/rpc/host-supervisor-log.ts", import.meta.url);
	const timing = new URL("../../../src/core/delivery-timing.ts", import.meta.url);
	const script = `
		import { once } from "node:events";
		import { setImmediate } from "node:timers/promises";
		import { installSupervisedHostLogPrefix } from ${JSON.stringify(prefix.href)};
		installSupervisedHostLogPrefix();
		const { deliveryGate } = await import(${JSON.stringify(timing.href)});
		installSupervisedHostLogPrefix();
		const go = once(process.stdin, "data");
		process.stdout.write("ready\\n");
		const [mode] = await go;
		const ordinary = mode.toString() === "open";
		if (ordinary) process.stderr.write("ordinary before\\n");
		const result = await deliveryGate(true, "final", async () => {
			await setImmediate();
			return 42;
		});
		await setImmediate();
		// The diagnostic fd is asynchronous. Frame the completed writes without
		// guessing how many event-loop turns the real pipe needs.
		if (ordinary) process.once("beforeExit", () => process.stderr.write("ordinary after\\n"));
		process.stdout.write("continued:" + result + "\\n");
	`;
	const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", script], {
		env: {
			...process.env,
			[HOST_INSTANCE_ID_ENV]: "synthetic-generation",
			[HOST_DAEMON_DIR_ENV]: "synthetic-daemon",
			SENPI_DELIVERY_TIMING: "1",
		},
		stdio: "pipe",
	});
	let stdout = "";
	let stderr = "";
	const closed = once(child, "close");
	const ready = once(child.stdout, "data");
	child.stdout.on("data", (data) => {
		stdout += data;
	});
	child.stderr.on("data", (data) => {
		stderr += data;
	});
	try {
		await Promise.race([
			ready,
			closed.then(() => {
				throw new Error(`child stopped before readiness: ${stderr}`);
			}),
		]);
		if (closeReader) {
			const disconnected = once(child.stderr, "close");
			child.stderr.destroy();
			await disconnected;
		}
		child.stdin.end(closeReader ? "closed" : "open");
		const [code] = await closed;
		return { code, stdout, stderr };
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill();
	}
}

it("continues delivery after the supervised diagnostic pipe closes", async () => {
	const result = await supervised(true);
	expect(result.code).toBe(0);
	expect(result.stdout).toBe("ready\ncontinued:42\n");
});

it("keeps supervised timing anonymous without changing ordinary stderr", async () => {
	const result = await supervised(false);
	expect(result.code).toBe(0);
	const ordinary = /^\d{4}-\d\d-\d\dT\S+ gen=syntheti pid=\d+ ordinary /;
	expect(result.stderr.trim().split("\n")).toEqual([
		expect.stringMatching(ordinary.source + "before$"),
		"senpi delivery-timing final start",
		expect.stringMatching(/^senpi delivery-timing final finish \d+\.\d{3}ms$/),
		expect.stringMatching(ordinary.source + "after$"),
	]);
});
