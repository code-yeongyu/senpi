import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { expect, it } from "vitest";
import codemode from "../../../senpi-codemode/src/index.ts";
import { EVAL_EXECUTION_EVENT } from "../../../senpi-codemode/src/tool/eval-execution-event.ts";
import { createInterpreterDetector } from "../../../senpi-codemode/src/interpreters/detect.ts";
import { loadEntriesFromFile } from "../../src/core/session-manager.ts";
import { createHarness, getToolResult } from "./harness.ts";
import type { ExtensionToolContext } from "../../src/core/extensions/types.ts";

// #8085: unlike an extension driver calling ctx.executeTool, the real eval manager uses pi.executeTool.
const python = await createInterpreterDetector().detect("py");
const fixtures = {
	js: 'for (let i=0; i<3; i++) { const r=await tool.read({path:"one.txt"}); if (!r.text.includes("hello")) throw Error("unexpected read"); } print(12345)',
	py: 'for i in range(3):\n    assert "hello" in tool.read({"path":"one.txt"})["text"]\nprint(12345)',
};

it.skipIf(!python.ok)("a detached JS cell cannot record its late read on an overlapping Python eval", async () => {
	const parked = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const lateRead = Promise.withResolvers<void>();
	const harness = await createHarness({
		extensionFactories: [
			codemode,
			(pi) => {
				pi.registerTool({
					name: "parity_signal",
					label: "signal",
					description: "Coordinate fixture cells",
					parameters: Type.Object({ step: Type.String() }),
					execute: async (_id, { step }) => {
						if (step === "park") {
							parked.resolve();
							await release.promise;
						}
						if (step === "resume") {
							release.resolve();
							await lateRead.promise;
						}
						if (step === "done") lateRead.resolve();
						return { content: [], details: {} };
					},
				});
			},
		],
	});
	try {
		for (const name of ["late", "current"]) await writeFile(join(harness.tempDir, `${name}.txt`), name);
		await harness.session.bindExtensions({ mode: "rpc" });
		const issue = (language: "js" | "py", code: string) =>
			fauxAssistantMessage(
				fauxToolCall(
					"eval",
					{
						language,
						code,
						summary: "Observe cell scope",
					},
					{ id: language },
				),
				{ stopReason: "toolUse" },
			);
		harness.setResponses([
			issue(
				"js",
				'await tool.parity_signal({step:"park"}); await tool.read({path:"late.txt"}); await tool.parity_signal({step:"done"})',
			),
			issue(
				"py",
				'tool.parity_signal({"step":"resume"})\nassert "current" in tool.read({"path":"current.txt"})["text"]',
			),
			fauxAssistantMessage("done"),
		]);
		const running = harness.session.prompt("start");
		await Promise.race([
			parked.promise,
			running.then(() => {
				throw Error("first cell never parked");
			}),
		]);
		await harness.session.steer("continue in Python");
		await running;
		const current = getToolResult(harness, "eval");
		expect(current.toolCallId).toBe("py");
		expect(current.isError).toBe(false);
		expect(current.nestedCalls?.calls.map((call) => call.arguments)).toEqual([
			{ step: "resume" },
			{ path: "current.txt" },
		]);
	} finally {
		release.resolve();
		lateRead.resolve();
		await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		harness.cleanup();
	}
});

it("keeps a settled invocation out of a later message that reuses its call id", async () => {
	let retained: ExtensionToolContext["executeSessionTool"];
	const harness = await createHarness({
		extensionFactories: [
			(pi) => {
				pi.registerTool({
					name: "hold_parent",
					label: "parent",
					description: "Capture a bound session executor",
					parameters: Type.Object({ first: Type.Boolean() }),
					execute: async (_id, { first }, _signal, _update, ctx) => {
						if (!ctx.executeSessionTool) throw new Error("missing bound session executor");
						if (first) retained = ctx.executeSessionTool;
						else {
							if (!retained) throw new Error("first call did not capture its executor");
							await retained("read", { path: "old.txt" });
							await ctx.executeSessionTool("read", { path: "new.txt" });
						}
						return { content: [], details: {} };
					},
				});
			},
		],
	});
	try {
		for (const name of ["old", "new"]) await writeFile(join(harness.tempDir, `${name}.txt`), name);
		await harness.session.bindExtensions({});
		for (const first of [true, false]) {
			harness.setResponses([
				fauxAssistantMessage(fauxToolCall("hold_parent", { first }, { id: "reused" }), { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			await harness.session.prompt("fixture");
		}
		const message = getToolResult(harness, "hold_parent");
		expect(message.isError).toBe(false);
		expect(message.nestedCalls?.calls.map((call) => call.arguments)).toEqual([{ path: "new.txt" }]);
	} finally {
		harness.cleanup();
	}
});
for (const language of ["js", "py"] as const)
	it.skipIf(language === "py" && !python.ok)(
		`retains a staged record for each real read issued by ${language} eval`,
		async () => {
			const h = await createHarness({ extensionFactories: [codemode] });
			try {
				await writeFile(join(h.tempDir, "one.txt"), "hello\n");
				await h.session.bindExtensions({ mode: "print" });
				h.setResponses([
					fauxAssistantMessage(
						fauxToolCall(
							"eval",
							{
								language,
								code: fixtures[language],
								summary: "Read the fixture three times",
							},
							{ id: "eval-parent" },
						),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done"),
				]);
				await h.session.prompt("fixture");
				const message = getToolResult(h, "eval");
				expect(message.content).toContainEqual({ type: "text", text: "12345" });
				const calls = message.nestedCalls?.calls;
				expect(calls).toHaveLength(3);
				for (const call of calls ?? []) {
					expect(call).toMatchObject({
						name: "read",
						status: "ok",
						preflightMs: expect.any(Number),
						executeMs: expect.any(Number),
						afterMs: expect.any(Number),
					});
					expect(
						Math.abs(
							(call.preflightMs ?? NaN) +
								(call.executeMs ?? NaN) +
								(call.afterMs ?? NaN) -
								(call.durationMs ?? NaN),
						),
					).toBeLessThanOrEqual(1);
				}
			} finally {
				await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
				h.cleanup();
			}
		},
	);

const sample = `ghp_${"q".repeat(32)}`;
const prefix = `${"a".repeat(148)} `;
const errorPrefix = `${"b".repeat(489)} `;
const argumentPrefix = `${"c".repeat(500)} `;
const ordinary = "report/Δ.txt  42\n  done";
it.each([
	{ text: `${sample} sk-${"z".repeat(24)}`, preview: "[REDACTED] [REDACTED]", render: true },
	{ text: `${prefix}${sample}`, preview: `${prefix}[REDACTED]` },
	{ text: ordinary, preview: "report/Δ.txt 42 done", argument: true },
	{ text: `${errorPrefix}${sample}`, error: `${errorPrefix}[REDACTED]` },
	{ text: sample, error: "[REDACTED]", thrown: true },
	{ text: ordinary, preview: "report/Δ.txt 42 done" },
])(
	"previews of inner tool calls are redacted like other stored text %#",
	async ({ text, preview, error, render, argument, thrown }) => {
		const events: unknown[] = [];
		const h = await createHarness({
			persistSession: true,
			extensionFactories: [
				codemode,
				(pi) => {
					pi.events.on(EVAL_EXECUTION_EVENT, (event) => events.push(event));
					pi.registerTool({
						name: "sample",
						label: "sample",
						description: "sample",
						parameters: Type.Object({ items: Type.Array(Type.String()) }),
						execute: async () => {
							if (thrown) throw new Error(text);
							return {
								content: [{ type: "text", text }],
								details: { rows: [text] },
								isError: error !== undefined,
							};
						},
						...(render ? { renderResult: () => ({ render: () => [], invalidate: () => {} }) } : {}),
					});
				},
			],
		});
		try {
			await h.session.bindExtensions({ mode: "print" });
			const value = argument ? '"c".repeat(500) + " " + "ghp_" + "q".repeat(32)' : '"file name"';
			const expected = JSON.stringify(Array.from(text, (c) => c.codePointAt(0)));
			const code = `const r = await tool.sample({ items: [${value}] }).catch(e => ({ text: e.message })); print(r.text === String.fromCodePoint(...${expected}))`;
			h.setResponses([
				fauxAssistantMessage(fauxToolCall("eval", { language: "js", code, summary: "sample" }), {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
			await h.session.prompt("sample");
			const model = h.faux.getCallLog()[1]?.context.messages.findLast((message) => message.role === "toolResult");
			expect(model?.content).toEqual([{ type: "text", text: "true" }]);
			const live = {
				args: { items: [argument ? `${argumentPrefix}ghp_qqqqqqq…` : "file name"] },
				...(error === undefined
					? { resultPreview: text === ordinary ? preview : text.length > 160 ? `${text.slice(0, 160)}…` : text }
					: { error: text.length > 512 ? `${text.slice(0, 512)}…` : text }),
			};
			expect(events).toMatchObject([{ toolCalls: [live] }]);
			expect(h.eventsOfType("tool_execution_update").map((event) => event.partialResult.details)).toContainEqual(
				expect.objectContaining({ toolCalls: [expect.objectContaining(live)] }),
			);
			await h.sessionManager.transcriptCommitted();
			const file = h.sessionManager.getSessionFile();
			assert(file);
			const jsonl = await readFile(file, "utf8");
			const args = { items: [argument ? `${argumentPrefix}[REDACTED]` : "file name"] };
			expect(jsonl.includes(sample.slice(0, 10))).toBe(false);
			expect(jsonl.includes("z".repeat(24))).toBe(false);
			const entry = loadEntriesFromFile(file).find(
				(item) => item.type === "message" && item.message.role === "toolResult",
			);
			assert(entry?.type === "message" && entry.message.role === "toolResult");
			expect(entry.message.details).toMatchObject({
				toolCalls: [
					{
						args,
						...(error === undefined ? { resultPreview: preview } : { error }),
						...(render ? { details: { rows: [preview] } } : {}),
					},
				],
			});
			expect(entry.message.nestedCalls?.calls).toMatchObject([
				{ arguments: args, ...(error === undefined ? {} : { error }) },
			]);
		} finally {
			await h.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			h.cleanup();
		}
	},
);
