import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createToolMachine } from "../../src/core/tools/machine.ts";
import { createCoreReadTool } from "../../src/core/tools/read-core.ts";
import { createReadTool } from "../../src/core/tools/read.ts";
import { createFakeMachine } from "./support/fake-machine.ts";

describe("read on a configured machine (senpi#8981)", () => {
	let cwd: string;
	const args = { path: "input.txt" };

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), "read-input-"));
	});

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
	});

	it("needs only a read-access stat and one payload after the worker resolves a path", async () => {
		writeFileSync(join(cwd, args.path), "hello");
		const ops = createFakeMachine({ scripts: {}, errorCodes: "op" });
		const machine = createToolMachine({ ops });
		const tool = createCoreReadTool(cwd, { machine, resolveReadPath: async (path) => join(cwd, path) });

		const result = await tool.execute("r", args);

		expect(result.content).toEqual([{ type: "text", text: "hello" }]);
		expect(ops.calls).toEqual(["files.stat", "files.read"]);
	});

	it("classifies the configured machine's bytes even when the local name contains an image", async () => {
		writeFileSync(join(cwd, args.path), "GIF89a");
		const ops = createFakeMachine({ scripts: {}, errorCodes: "fs" });
		const bytes = new TextEncoder().encode("remote text");
		const machine = createToolMachine({
			ops: {
				...ops,
				files: {
					...ops.files,
					read: async ({ path }) => ({ path, bytes, offset: 0, size: bytes.length }),
				},
			},
		});

		const result = await createReadTool(cwd, { machine }).execute("r", args);

		expect(result.content).toEqual([{ type: "text", text: "remote text" }]);
	});

	it("never opens a payload when the machine denies read access", async () => {
		writeFileSync(join(cwd, args.path), "unread");
		const ops = createFakeMachine({ scripts: {}, errorCodes: "fs" });
		const denied = new Error("read refused");
		const machine = createToolMachine({
			ops: {
				...ops,
				files: {
					...ops.files,
					stat: (req, ctx) => (req.access === "read" ? Promise.reject(denied) : ops.files.stat(req, ctx)),
				},
			},
		});

		await expect(createReadTool(cwd, { machine }).execute("r", args)).rejects.toBe(denied);
		expect(ops.calls).toEqual([]);
	});

	it("keeps the default PNG signature window bounded to 4,100 bytes", async () => {
		const bytes = Buffer.alloc(4200);
		bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
		bytes.write("IHDR", 12);
		bytes.writeUInt32BE(4100 - 33 - 12, 33);
		bytes.write("tEXt", 37);
		// The acTL chunk starts immediately beyond the header inspected for animation.
		bytes.write("acTL", 4104);
		writeFileSync(join(cwd, args.path), bytes);
		const machine = createToolMachine({ ops: createFakeMachine({ scripts: {}, errorCodes: "op" }) });

		const result = await createCoreReadTool(cwd, { machine }).execute("r", args);

		expect(result.content[1]).toEqual({ type: "image", mimeType: "image/png", data: bytes.toString("base64") });
	});

	it("honors a host detector that returns null, and does not add a detector to custom operations", async () => {
		const text = "GIF89a";
		writeFileSync(join(cwd, args.path), text);
		const ops = createFakeMachine({ scripts: {}, errorCodes: "fs" });
		const machine = createToolMachine({ ops });
		const host = createCoreReadTool(cwd, { machine, detectImageMimeType: async () => null });
		const custom = createReadTool(cwd, {
			machine,
			operations: { access: async () => {}, readFile: async () => new TextEncoder().encode(text) },
		});

		expect((await host.execute("host", args)).content).toEqual([{ type: "text", text }]);
		expect((await custom.execute("custom", args)).content).toEqual([{ type: "text", text }]);
	});

	it("does not start the payload after cancellation inside a supplied detector", async () => {
		const controller = new AbortController();
		const calls: string[] = [];
		const tool = createReadTool(cwd, {
			operations: {
				access: async () => {
					calls.push("access");
				},
				detectImageMimeType: async () => {
					calls.push("detect");
					controller.abort();
					return null;
				},
				readFile: async () => {
					calls.push("read");
					return new Uint8Array();
				},
			},
		});

		await expect(tool.execute("r", args, controller.signal)).rejects.toThrow("Operation aborted");
		expect(calls).toEqual(["access", "detect"]);
	});
});
