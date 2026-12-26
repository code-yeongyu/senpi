import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { createEventBus } from "../../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../src/core/extensions/loader.ts";
import { StaleExtensionContextError } from "../../src/core/extensions/stale-context-error.ts";
import {
	type EvalBinding,
	EvalBindingError,
	type EvalBindingScope,
	type ExtensionAPI,
	type ExtensionFactory,
} from "../../src/index.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../utilities.ts";
import { createHarness } from "./harness.ts";

const fixture: EvalBinding = {
	name: "sample",
	documentation: "sample() returns a value",
	javascript: "globalThis.sample = () => 1",
	python: "def sample(): return 1",
	dispatch: async (input) => input,
};

function loader() {
	const runtime = createExtensionRuntime();
	const bus = createEventBus();
	return (factory: ExtensionFactory) => loadExtensionFromFactory(factory, process.cwd(), bus, runtime);
}

const register: ExtensionFactory = (api) => api.registerEvalBinding(fixture);
const legacy: ExtensionFactory = (api) =>
	api.registerTool({
		name: "legacy",
		label: "Legacy",
		description: "Legacy tool",
		parameters: Type.Object({}),
		kernelPrelude: { ...fixture, exports: ["sample"] },
		execute: async () => ({ content: [], details: {} }),
	});

const kernelGlobalNames = ["display", "__internal", "wait", "class", "JSON", "undefined", "constructor"];
// senpi#9352: Python 3 builtins (functions, types, constants and exceptions) plus the opt-in JS `scope` helper.
const pythonBuiltinNames = (
	"scope len open range list str dict int set map filter type id input sum min max abs sorted enumerate " +
	"zip next iter getattr setattr hasattr isinstance issubclass object vars globals locals compile exec " +
	"eval help repr format bin hex oct ord chr any all bytes bytearray tuple float bool complex frozenset " +
	"memoryview slice reversed divmod pow hash callable classmethod staticmethod property print super " +
	"round ascii breakpoint aiter anext dir delattr BaseException Exception ValueError TypeError KeyError " +
	"RuntimeError OSError StopIteration NotImplemented Ellipsis"
).split(" ");

describe("standalone eval bindings", () => {
	it.each([...kernelGlobalNames, ...pythonBuiltinNames])(
		"reserves kernel global or Python builtin %s",
		async (name) => {
			await expect(loader()((api) => api.registerEvalBinding({ ...fixture, name }))).rejects.toMatchObject({
				code: "reserved",
				bindingName: name,
			});
		},
	);

	it.each([
		["bash", "tool_collision"],
		["a.b", "invalid"],
	])("rejects unusable binding %s", async (name, code) => {
		await expect(loader()((api) => api.registerEvalBinding({ ...fixture, name }))).rejects.toMatchObject({
			code,
			bindingName: name,
		});
	});

	it("rolls back duplicate registrations and never replaces the committed owner", async () => {
		const load = loader();
		await expect(
			load((api) => {
				register(api);
				register(api);
			}),
		).rejects.toBeInstanceOf(EvalBindingError);
		await load(register);
		await expect(load(register)).rejects.toMatchObject({ code: "duplicate", bindingName: "sample" });
		await load((api) => {
			expect(api.getEvalBindings()).toEqual([
				{
					name: "sample",
					javascript: fixture.javascript,
					python: fixture.python,
					documentation: fixture.documentation,
				},
			]);
		});
	});

	it("rejects tool prelude collisions in either order, even when the tool name differs", async () => {
		for (const [first, second] of [
			[register, legacy],
			[legacy, register],
		] as const) {
			const load = loader();
			await load(first);
			await expect(load(second)).rejects.toMatchObject({ code: "tool_collision", bindingName: "sample" });
		}
	});

	it("rechecks staged names when a competing factory commits first", async () => {
		const load = loader();
		await expect(
			load(async (api) => {
				api.registerEvalBinding(fixture);
				await load(register);
			}),
		).rejects.toMatchObject({ code: "duplicate" });
	});

	it("drops a loaded binding when its owner is excluded from the runner", async () => {
		const visible: string[] = [];
		const loaded = await createTestExtensionsResult([
			register,
			(api) => {
				api.on("session_start", () => {
					visible.push(...api.getEvalBindings().map((binding) => binding.name));
				});
				api.registerEvalBinding({ ...fixture, name: "kept" });
			},
		]);
		const resourceLoader = createTestResourceLoader({
			extensionsResult: { ...loaded, extensions: loaded.extensions.slice(1) },
		});
		const harness = await createHarness({ resourceLoader });
		try {
			await harness.session.bindExtensions({});
			expect(visible).toEqual(["kept"]);
		} finally {
			harness.cleanup();
		}
	});

	it("dispatches only within the owning session, and on retirement aborts pending calls and refuses new ones", async () => {
		const pending = Promise.withResolvers<string>();
		const dispatch = vi.fn<EvalBinding["dispatch"]>(async (input, scope) =>
			input === "hold" ? pending.promise : scope.cellId,
		);
		let host: ExtensionAPI;
		const harness = await createHarness({
			extensionFactories: [
				(api) => {
					host = api;
				},
				(api) => api.registerEvalBinding({ ...fixture, dispatch }),
			],
		});
		try {
			const scope: EvalBindingScope = {
				sessionId: harness.sessionManager.getSessionId(),
				generation: 1,
				cellId: "cell",
				turnIndex: 0,
				scopeId: "scope",
				signal: new AbortController().signal,
			};
			const call = (input: string, context = scope, name = "sample") =>
				host.dispatchEvalBinding(name, input, context);
			await expect(call("read", { ...scope, sessionId: "other" })).rejects.toMatchObject({ code: "wrong_session" });
			await expect(call("read", scope, "missing")).rejects.toMatchObject({ code: "unknown" });
			await expect(call("read", { ...scope, signal: AbortSignal.abort() })).rejects.toMatchObject({
				name: "AbortError",
			});
			expect(dispatch).not.toHaveBeenCalled();
			await expect(call("read")).resolves.toBe("cell");
			const held = call("hold");
			harness.getExtensionRunner().invalidate();
			expect(dispatch.mock.calls.at(-1)?.[1].signal.aborted).toBe(true);
			pending.resolve("late");
			// The handler finished: its outcome is what happened, even though the session no longer takes calls (senpi#9693).
			await expect(held).resolves.toBe("late");
			await expect(call("read")).rejects.toBeInstanceOf(StaleExtensionContextError);
		} finally {
			harness.cleanup();
		}
	});

	// senpi#9693: the handler had already acted, but the caller was told the call was aborted.
	it("returns the outcome a handler settled while its call was being aborted", async () => {
		const cells = { press: new AbortController(), refuse: new AbortController() };
		const outcome = { disposition: "delivered" };
		const acted: string[] = [];
		let host: ExtensionAPI;
		const harness = await createHarness({
			extensionFactories: [
				(api) => {
					host = api;
				},
				(api) =>
					api.registerEvalBinding({
						...fixture,
						dispatch: async (input, scope) => {
							acted.push(String(input));
							cells[input === "refuse" ? "refuse" : "press"].abort();
							expect(scope.signal.aborted).toBe(true);
							if (input === "refuse") throw new Error("the window refused the input");
							return outcome;
						},
					}),
			],
		});
		try {
			const call = (input: string, signal: AbortSignal) =>
				host.dispatchEvalBinding("sample", input, {
					sessionId: harness.sessionManager.getSessionId(),
					generation: 1,
					cellId: "cell",
					turnIndex: 0,
					scopeId: "scope",
					signal,
				});

			await expect(call("press", cells.press.signal)).resolves.toEqual(outcome);
			await expect(call("refuse", cells.refuse.signal)).rejects.toThrow("the window refused the input");
			await expect(call("again", cells.press.signal)).rejects.toMatchObject({ name: "AbortError" });
			expect(acted).toEqual(["press", "refuse"]);
		} finally {
			harness.cleanup();
		}
	});
});
