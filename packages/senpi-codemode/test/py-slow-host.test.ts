import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BridgeServerHandle, startBridgeServer } from "../src/bridge/http-server.ts";
import { createInterpreterDetector } from "../src/interpreters/detect.ts";
import { PythonKernel } from "../src/kernels/py/kernel.ts";
import { hasPython3, runCell } from "./py-kernel/fixtures.ts";

const SOCKET_DEFAULT_SECONDS = 0.05;
const HOST_ANSWER_MS = 200;
const CELL_BOUND_MS = 25_000;

/** A host that answers later than the process's default socket timeout, except for `hold`, which it never answers. */
describe.skipIf(!(await hasPython3()))("Python cell calls to a slow host", () => {
	let bridge: BridgeServerHandle;
	let kernel: PythonKernel;
	let held: PromiseWithResolvers<AbortSignal>;

	beforeEach(async () => {
		held = Promise.withResolvers<AbortSignal>();
		const slowly = (answer: string) =>
			new Promise<string>((resolve) => {
				setTimeout(() => resolve(answer), HOST_ANSWER_MS);
			});
		bridge = await startBridgeServer({
			onCall: async ({ toolName, signal }) => {
				if (toolName !== "hold") return await slowly("called");
				held.resolve(signal);
				return await new Promise<never>(() => undefined);
			},
			onCompletion: async () => await slowly("completed"),
			onEmit: async () => undefined,
		});
		const detected = await createInterpreterDetector().detect("py");
		if (!detected.ok) throw new Error("python unavailable");
		kernel = await PythonKernel.start({
			interpreterPath: detected.path,
			sessionId: `py-slow-host-${crypto.randomUUID()}`,
			cwd: process.cwd(),
			connection: { port: bridge.port, token: bridge.token },
		});
	});

	afterEach(async () => {
		await kernel.close();
		await bridge.close();
	});

	it("have no socket timeout, neither their own nor the process's default", async () => {
		const cell = [
			"import socket, sys",
			"main = sys.modules['__main__']",
			"real, limits = main._BRIDGE_OPENER, []",
			"class Recording:",
			"    def open(self, request, **options):",
			"        limits.append(options.get('timeout', 'not given'))",
			"        return real.open(request, **options)",
			"main._BRIDGE_OPENER = Recording()",
			`socket.setdefaulttimeout(${SOCKET_DEFAULT_SECONDS})`,
			"try:",
			"    answers = [tool.slow(), agent('work'), completion('work')]",
			"finally:",
			"    socket.setdefaulttimeout(None)",
			"    main._BRIDGE_OPENER = real",
			"answers, limits",
		].join("\n");

		expect(await runCell(kernel, cell)).toMatchObject({
			ok: true,
			valueRepr: "(['called', 'called', 'completed'], [None, None, None])",
		});
	});

	it("end when the cell is interrupted, on the host too, and the kernel runs the next cell", async () => {
		await runCell(kernel, "marker = 'kept'");
		const cell = kernel.run({ cellId: "waiting", code: "tool.hold()", timeoutMs: CELL_BOUND_MS });
		const signal = await held.promise;
		const aborted = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));

		const { stateRetained } = await kernel.interrupt("stop", "waiting");

		expect(await cell).toMatchObject({ ok: false });
		await aborted;
		expect(await stateRetained).toBe(true);
		expect(await runCell(kernel, "marker")).toMatchObject({ ok: true, valueRepr: "'kept'" });
	});
});
