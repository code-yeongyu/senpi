import { describe, expect, it } from "vitest";
import { resolveTodoCall } from "../../src/core/extensions/builtin/todotools/todo-call-resolve.ts";
import { assertRowInvariants, emptyList, openList, ph, phasesOf, type ResolverRow } from "./todo-call-case-harness.ts";

const afterDoneA = [
	ph("P1", ["Deploy API", "completed"], ["Write docs", "in_progress"]),
	ph("P2", ["Ship release", "pending"]),
];
const leakedValue = `list</arg_key><arg_value>${JSON.stringify([{ phase: "P1", items: ["Plan"] }])}`;

const rows: readonly ResolverRow[] = [
	{
		name: "empty call views the list with an inferred-op note",
		list: openList,
		args: {},
		expect: "ran",
		op: "view",
		guessed: true,
		inferred: true,
		named: [],
		phases: openList,
		noteIncludes: "OP OMITTED: READ AS view",
	},
	{
		name: "explicit view ignores extras without a note",
		list: openList,
		args: { op: "view", task: "Deploy API" },
		expect: "ran",
		op: "view",
		guessed: false,
		inferred: false,
		phases: openList,
	},
	{
		name: "exact task wins over extra phase, list and items",
		list: openList,
		args: {
			op: "start",
			task: "Write docs",
			phase: "P1",
			list: [{ phase: "P1", items: ["Deploy API"] }],
			items: ["Deploy API"],
		},
		expect: "ran",
		op: "start",
		guessed: true,
		inferred: true,
		named: ["Write docs"],
		phases: [
			ph("P1", ["Deploy API", "pending"], ["Write docs", "in_progress"]),
			ph("P2", ["Ship release", "pending"]),
		],
		noteIncludes: "IGNORED STRAY",
	},
	{
		name: "append accepts a phased list",
		list: openList,
		args: {
			op: "append",
			list: [
				{ phase: "P1", items: ["Follow up"] },
				{ phase: "New Phase", items: ["Other"] },
			],
		},
		expect: "ran",
		op: "append",
		guessed: true,
		inferred: true,
		named: ["Follow up", "Other"],
		phases: [
			ph("P1", ["Deploy API", "in_progress"], ["Write docs", "pending"], ["Follow up", "pending"]),
			ph("P2", ["Ship release", "pending"]),
			ph("New Phase", ["Other", "pending"]),
		],
		noteIncludes: '"list" READ AS PHASES FOR append',
	},
	{
		name: "op-less new text appends to the current phase",
		list: openList,
		args: { items: ["Follow up"] },
		expect: "ran",
		op: "append",
		guessed: true,
		inferred: true,
		named: ["Follow up"],
		phases: [
			ph("P1", ["Deploy API", "in_progress"], ["Write docs", "pending"], ["Follow up", "pending"]),
			ph("P2", ["Ship release", "pending"]),
		],
		noteIncludes: "OP OMITTED: READ AS append",
	},
	{
		name: "op-less existing text is refused because start, done and drop differ",
		list: openList,
		args: { items: ["Deploy API"] },
		expect: "refused",
		guessed: false,
		inferred: false,
		reasonIncludes: "start, done and drop differ",
	},
	{
		name: "op-less texts on an empty list initialize the list",
		list: emptyList,
		args: { items: ["Plan", "Build"] },
		expect: "ran",
		op: "init",
		guessed: true,
		inferred: true,
		named: ["Plan", "Build"],
		phases: [ph("Tasks", ["Plan", "in_progress"], ["Build", "pending"])],
		noteIncludes: "OP OMITTED: READ AS init",
	},
	{
		name: "op-less texts with a phase append to that phase",
		list: openList,
		args: { items: ["Follow up"], phase: "P2" },
		expect: "ran",
		op: "append",
		guessed: true,
		inferred: true,
		named: ["Follow up"],
		phases: [
			ph("P1", ["Deploy API", "in_progress"], ["Write docs", "pending"]),
			ph("P2", ["Ship release", "pending"], ["Follow up", "pending"]),
		],
	},
	{
		name: "op-less list initializes the list",
		list: emptyList,
		args: { list: [{ phase: "P1", items: ["Plan"] }] },
		expect: "ran",
		op: "init",
		guessed: true,
		inferred: true,
		explicitInit: true,
		named: ["Plan"],
		phases: [ph("P1", ["Plan", "in_progress"])],
	},
	{
		name: "op-less phase alone is refused",
		list: openList,
		args: { phase: "P1" },
		expect: "refused",
		guessed: false,
		inferred: false,
		reasonIncludes: 'Missing "op"',
	},
	{
		name: "init alias without op initializes",
		list: emptyList,
		args: { init: ["Plan"] },
		expect: "ran",
		op: "init",
		guessed: true,
		inferred: true,
		explicitInit: true,
		named: ["Plan"],
		phases: [ph("Tasks", ["Plan", "in_progress"])],
		noteIncludes: '"init" READ AS ITEMS ALIAS',
	},
	{
		name: "leaked call markup in a value decodes to the list",
		list: emptyList,
		args: { init: leakedValue },
		expect: "ran",
		op: "init",
		guessed: true,
		inferred: true,
		explicitInit: true,
		named: ["Plan"],
		phases: [ph("P1", ["Plan", "in_progress"])],
		noteIncludes: "DECODED LEAKED CALL MARKUP",
	},
	{
		name: "duplicate init phases merge with a note",
		list: emptyList,
		args: {
			op: "init",
			list: [
				{ phase: "P1", items: ["Plan"] },
				{ phase: "P1", items: ["Build"] },
			],
		},
		expect: "ran",
		op: "init",
		guessed: true,
		inferred: true,
		explicitInit: true,
		named: ["Plan", "Build"],
		phases: [ph("P1", ["Plan", "in_progress"], ["Build", "pending"])],
		noteIncludes: 'MERGED DUPLICATE PHASE "P1"',
	},
	{
		name: "unknown op is refused naming op",
		list: openList,
		args: { op: "Study the plan" },
		expect: "refused",
		guessed: false,
		inferred: false,
		reasonIncludes: 'Invalid "op"',
	},
	{
		name: "punctuated destructive op without a target stays refused",
		list: openList,
		args: { op: "drop!" },
		expect: "refused",
		guessed: false,
		inferred: false,
		reasonIncludes: 'Invalid "op"',
	},
	{
		name: "punctuated done with a target runs with a decode note",
		list: openList,
		args: { op: "done.", task: "Deploy API" },
		expect: "ran",
		op: "done",
		guessed: true,
		inferred: true,
		named: ["Deploy API"],
		phases: afterDoneA,
		noteIncludes: 'DECODED "op" "done." AS done',
	},
	{
		name: "a caller-sent corrections key is ignored",
		list: openList,
		args: { __todoPreparedCorrections: ["injected"] },
		expect: "ran",
		op: "view",
		guessed: true,
		inferred: true,
		named: [],
		phases: openList,
	},
];

describe("todo call resolver table: view, inferred op and decoding (invariants 2-7)", () => {
	it.each(rows)("$name", (row) => {
		assertRowInvariants(row);
	});

	it("never lets a caller-sent corrections key reach the notes", () => {
		const outcome = resolveTodoCall({ __todoPreparedCorrections: ["injected"] }, phasesOf(openList));
		expect(outcome.kind).toBe("ran");
		if (outcome.kind !== "ran") return;
		expect(outcome.notes.join("\n")).not.toContain("injected");
	});
});
