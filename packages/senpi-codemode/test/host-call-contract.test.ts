import type { ExtensionAPI } from "@code-yeongyu/senpi";
import { describe, expect, it, vi } from "vitest";
import { BindingSession, dispatchBinding } from "../src/bridge/host-call-contract.ts";

const args = { name: "probe", input: null };
function session(dispatchEvalBinding: ExtensionAPI["dispatchEvalBinding"]) {
	const host = new BindingSession({
		dispatchEvalBinding,
		getEvalBindings: () => [{ name: "probe", javascript: "", python: "", documentation: "" }],
	});
	host.start("fixture", 1);
	return host;
}

describe("host binding lifetime", () => {
	it("rejects another cell's token, a repeated turn index and a replaced session before dispatch", async () => {
		const dispatch = vi.fn(async () => null);
		const host = session(dispatch);
		const signal = new AbortController().signal;
		host.beginTurn(2);
		const first = host.bind("first", signal);
		const second = host.bind("second", signal);
		await expect(dispatchBinding(second, first.token, args, signal)).rejects.toMatchObject({
			code: "host_call_stale_scope",
		});
		host.beginTurn(2);
		await expect(dispatchBinding(first, first.token, args, signal)).rejects.toMatchObject({
			code: "host_call_stale_scope",
		});
		const previous = host.bind("previous", signal);
		host.start("fixture", 2);
		await expect(dispatchBinding(previous, previous.token, args, signal)).rejects.toMatchObject({
			code: "host_call_stale_scope",
		});
		expect(dispatch).not.toHaveBeenCalled();
	});
	it("rotates a language's kernel lifecycle signal on reset without touching the other language", () => {
		const host = session(async () => null);
		const signal = new AbortController().signal;
		const py = host.bind("py-cell", signal, "py");
		const js = host.bind("js-cell", signal, "js");
		const pyBefore = py.scope.lifecycle?.kernel;
		const jsBefore = js.scope.lifecycle?.kernel;

		host.resetKernel("py");

		const pyAfter = py.scope.lifecycle?.kernel;
		expect(pyBefore?.aborted).toBe(true);
		expect(pyBefore?.reason).toBe("reset");
		expect(pyAfter).not.toBe(pyBefore);
		expect(pyAfter?.aborted).toBe(false);
		expect(js.scope.lifecycle?.kernel).toBe(jsBefore);
		expect(jsBefore?.aborted).toBe(false);
	});

	it("ignores a kernel reset once the session is closed", () => {
		const host = session(async () => null);
		const py = host.bind("py-cell", new AbortController().signal, "py");
		host.close();
		const closed = py.scope.lifecycle?.kernel;

		host.resetKernel("py");

		expect(py.scope.lifecycle?.kernel).toBe(closed);
		expect(closed?.aborted).toBe(true);
	});

	it("stops waiting for an uncooperative binding when the transport closes", async () => {
		const pending = Promise.withResolvers<string>();
		const host = session(async () => await pending.promise);
		const cell = host.bind("first", new AbortController().signal);
		const transport = new AbortController();
		const result = dispatchBinding(cell, cell.token, args, transport.signal);
		transport.abort();
		await expect(result).rejects.toMatchObject({ code: "host_call_cancelled" });
		pending.resolve("late");
	});
	// senpi#9693: the binding had already acted, but the cell was told that the call was cancelled.
	it.each(["transport", "turn"] as const)(
		"returns the outcome a binding settled while its call was being aborted (%s)",
		async (source) => {
			const transport = new AbortController();
			const host = session(async (_name, input) => {
				if (source === "transport") transport.abort();
				else host.endTurn();
				if (input === "refuse") throw new Error("the window refused the input");
				return { disposition: "delivered" };
			});
			const call = (input: string) => {
				const cell = host.bind("first", new AbortController().signal);
				return dispatchBinding(cell, cell.token, { ...args, input }, transport.signal);
			};
			await expect(call("press")).resolves.toEqual({ disposition: "delivered" });
			if (source === "turn") await expect(call("refuse")).rejects.toThrow("the window refused the input");
			else await expect(call("again")).rejects.toMatchObject({ code: "host_call_cancelled" });
		},
	);
	it("limits binding time independently of the input", async () => {
		vi.useFakeTimers();
		try {
			const pending = Promise.withResolvers<string>();
			const cell = session(async () => await pending.promise).bind("first", new AbortController().signal);
			const result = dispatchBinding(cell, cell.token, { ...args, timeout: 999 }, undefined);
			const check = expect(result).rejects.toMatchObject({ code: "nested_tool_timeout" });
			await vi.advanceTimersByTimeAsync(55000);
			await check;
			pending.resolve("late");
		} finally {
			vi.useRealTimers();
		}
	});
	it.each([
		["iVBORw0KGgo=", "host_call_invalid_image"],
		["A".repeat(4 * 1024 * 1024 + 4), "host_call_result_too_large"],
	])("rejects invalid or oversized image %#", async (data, code) => {
		const cell = session(async () => ({ type: "image", mimeType: "image/png", data })).bind(
			"first",
			new AbortController().signal,
		);
		await expect(dispatchBinding(cell, cell.token, args, undefined)).rejects.toMatchObject({ code });
	});
});
