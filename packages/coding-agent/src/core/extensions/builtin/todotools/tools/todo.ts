// Ported and adapted from oh-my-pi's todo tool (MIT License).
// Copyright (c) 2025 Mario Zechner
// Copyright (c) 2025-2026 Can Bölük
// https://github.com/can1357/oh-my-pi

import { todoReceipt } from "../../../../todo-model-result.ts";
import { formatTodoSummaries } from "../todo-format.ts";
import { registerToolArgumentValidator } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { partialStrikethrough, strikeRevealCount } from "../../../../../modes/interactive/components/todo-strike.ts";
import type { Theme } from "../../../../../modes/interactive/theme/theme.ts";
import { resolvePromptSurface } from "../../../../dynamic-prompt/build.ts";
import { resolveActivePresetName } from "../../prompt-preset/active-preset.ts";
import { presetHandoffCueKind } from "../../prompt-preset/contract.ts";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionContext,
	ToolDefinition,
	ToolRenderContext,
	ToolRenderResultOptions,
} from "../../../types.ts";
import { isRecord } from "../todo-call-decode.ts";
import { readTodoCall } from "../todo-call-read.ts";
import { resolveTodoCall } from "../todo-call-resolve.ts";
import { textsOfField } from "../todo-call-targets.ts";
import { TODO_TOOL_DESCRIPTION } from "../prompt.ts";
import {
	captureListAsk,
	clonePhases,
	findTaskByContent,
	formatHandoffCue,
	formatSummary,
	getCompletionTransitions,
	getTodoMarker,
	handoffMomentOf,
	nextActionableTask,
	sanitizeTodoText,
	TODO_STATE_ENTRY_TYPE,
	type TodoAsk,
	type TodoCompletionTransition,
	type TodoOperation,
	type TodoPhase,
	type TodoStateEntry,
	type TodoToolDetails,
} from "../state.ts";

const TodoOperationSchema = Type.Union(
	[
		Type.Literal("init"),
		Type.Literal("start"),
		Type.Literal("done"),
		Type.Literal("rm"),
		Type.Literal("drop"),
		Type.Literal("append"),
		Type.Literal("view"),
	],
	{ description: "Operation to perform. Required: always pass it explicitly." },
);

const TodoPhaseInputSchema = Type.Object({
	phase: Type.String({ description: "Phase name, in the language the user writes in" }),
	items: Type.Array(Type.String({ description: "Task content, in the language the user writes in" }), {
		description: "Tasks for this phase",
		minItems: 1,
	}),
});

export const TODO_PARAMS_SCHEMA = Type.Object({
	op: Type.Optional(TodoOperationSchema),
	list: Type.Optional(Type.Array(TodoPhaseInputSchema, { description: "Phased task list for init" })),
	task: Type.Optional(Type.String({ description: "Exact task text copied from the previous todo result" })),
	phase: Type.Optional(Type.String({ description: "Exact phase name copied from the previous todo result" })),
	// Keep this unconstrained at the schema boundary. init and append return
	// operation-specific errors, while unrelated operations may ignore it.
	items: Type.Optional(
		Type.Array(Type.String({ description: "Task content, in the language the user writes in" }), {
			description: "Task texts to append",
		}),
	),
});

type TodoParams = Static<typeof TODO_PARAMS_SCHEMA>;

type TodoAccessors = {
	getCurrentPhases: () => TodoPhase[];
	setCurrentPhases: (phases: TodoPhase[]) => void;
	getCurrentAsk: () => TodoAsk | undefined;
	setCurrentAsk: (ask: TodoAsk | undefined) => void;
	syncWidget: (ctx: ExtensionContext, completedTasks?: readonly TodoCompletionTransition[]) => void;
	/** Records a call this extension instance executed, so its own result is not adopted again as a foreign list. */
	noteExecuted?: (toolCallId: string) => void;
};

function countLabel(count: number, singular: string): string {
	return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function renderCallLabel(rawArgs: unknown): string {
	const read = readTodoCall(rawArgs);
	if (read.op === undefined) return "todo";
	const phased =
		read.list.kind === "phases"
			? read.list.phases
			: read.items.kind === "phases"
				? read.items.phases
				: read.alias?.value.kind === "phases"
					? read.alias.value.phases
					: undefined;
	const texts = phased
		? phased.flatMap((entry) => entry.items)
		: [...textsOfField(read.task), ...textsOfField(read.items), ...textsOfField(read.list)];
	switch (read.op) {
		case "init":
			return `todo init (${countLabel(phased?.length ?? (texts.length > 0 ? 1 : 0), "phase")}, ${countLabel(
				texts.length,
				"task",
			)})`;
		case "append":
			return `todo append: ${sanitizeTodoText(read.phase ?? "") || "(missing phase)"} (${countLabel(texts.length, "item")})`;
		case "start":
		case "done":
		case "drop":
			return `todo ${read.op}: ${sanitizeTodoText(texts[0] ?? read.phase ?? "") || "(missing target)"}`;
		case "rm":
			return `todo rm: ${sanitizeTodoText(texts[0] ?? read.phase ?? "all") || "all"}`;
		case "view":
			return "todo view";
	}
}

export function phaseRomanNumeral(oneBasedIndex: number): string {
	if (oneBasedIndex <= 0) return "";
	const pairs: ReadonlyArray<readonly [number, string]> = [
		[1000, "M"],
		[900, "CM"],
		[500, "D"],
		[400, "CD"],
		[100, "C"],
		[90, "XC"],
		[50, "L"],
		[40, "XL"],
		[10, "X"],
		[9, "IX"],
		[5, "V"],
		[4, "IV"],
		[1, "I"],
	];
	let remaining = oneBasedIndex;
	let output = "";
	for (const [value, symbol] of pairs) {
		while (remaining >= value) {
			output += symbol;
			remaining -= value;
		}
	}
	return output;
}

function formatPhaseHeader(name: string, index: number, theme: Theme): string {
	return theme.fg("accent", theme.bold(`${phaseRomanNumeral(index)}. ${sanitizeTodoText(name)}`));
}

function formatPhaseSummary(phase: TodoPhase, index: number, theme: Theme): string {
	const closed = phase.tasks.filter((task) => task.status === "completed" || task.status === "abandoned").length;
	return theme.fg(
		"dim",
		`${phaseRomanNumeral(index)}. ${sanitizeTodoText(phase.name)} - ${closed}/${phase.tasks.length} done`,
	);
}

function formatTaskLine(
	task: TodoPhase["tasks"][number],
	theme: Theme,
	completionKeys: ReadonlySet<string>,
	frame: number | undefined,
): string {
	const content = sanitizeTodoText(task.content);
	const line = `${getTodoMarker(task.status)} ${content}`;
	switch (task.status) {
		case "completed": {
			const reveal = completionKeys.has(task.content) ? strikeRevealCount(line, frame) : undefined;
			return reveal === undefined
				? theme.fg("dim", theme.strikethrough(line))
				: theme.fg(
						"dim",
						partialStrikethrough(line, reveal, (text) => theme.strikethrough(text)),
					);
		}
		case "in_progress":
			return theme.fg("accent", theme.bold(line));
		case "abandoned":
			return theme.fg("dim", line);
		case "pending":
			return line;
	}
}

function computeTouchedPhases(
	args: unknown,
	operation: TodoOperation | undefined,
	phases: readonly TodoPhase[],
	completedTasks: readonly TodoCompletionTransition[],
): Set<string> | null {
	const touched = new Set<string>();
	const activeTask = nextActionableTask(phases);
	if (activeTask) {
		const activePhase = phases.find((phase) => phase.tasks.includes(activeTask));
		if (activePhase) touched.add(activePhase.name);
	}
	for (const transition of completedTasks) touched.add(transition.phase);
	// Exhaustive over TodoOperation | undefined so adding an operation is a typecheck
	// failure here rather than a silent fall-through into target-scoped highlighting.
	switch (operation) {
		case "init":
			for (const phase of phases) touched.add(phase.name);
			break;
		case "start":
		case "done":
		case "drop":
		case "rm":
		case "append":
		case "view":
		case undefined: {
			if (isRecord(args) && typeof args.phase === "string" && args.phase) {
				const phase = phases.find((candidate) => candidate.name === args.phase);
				if (phase) touched.add(phase.name);
			}
			if (isRecord(args) && typeof args.task === "string" && args.task) {
				const hit = findTaskByContent([...phases], args.task);
				if (hit) touched.add(hit.phase.name);
			}
			break;
		}
		default: {
			const _exhaustive: never = operation;
			return touched.size > 0 ? touched : null;
		}
	}
	return touched.size > 0 ? touched : null;
}

const EMPTY_SET: ReadonlySet<string> = new Set();

function renderTodoPhases(
	phases: readonly TodoPhase[],
	completedTasks: readonly TodoCompletionTransition[],
	options: ToolRenderResultOptions,
	args: unknown,
	operation: TodoOperation | undefined,
	theme: Theme,
	frame: number | undefined,
): string {
	const visiblePhases = phases.filter((phase) => phase.tasks.length > 0);
	if (visiblePhases.length === 0) return "";

	const touched =
		options.expanded || visiblePhases.length === 1
			? null
			: computeTouchedPhases(args, operation, visiblePhases, completedTasks);
	const completionKeysByPhase = new Map<string, Set<string>>();
	for (const transition of completedTasks) {
		let completionKeys = completionKeysByPhase.get(transition.phase);
		if (!completionKeys) {
			completionKeys = new Set();
			completionKeysByPhase.set(transition.phase, completionKeys);
		}
		completionKeys.add(transition.content);
	}
	const lines: string[] = [];
	for (let index = 0; index < visiblePhases.length; index += 1) {
		const phase = visiblePhases[index];
		const oneBasedIndex = index + 1;
		if (touched && !touched.has(phase.name)) {
			lines.push(formatPhaseSummary(phase, oneBasedIndex, theme));
			continue;
		}
		lines.push(formatPhaseHeader(phase.name, oneBasedIndex, theme));
		const completionKeys = completionKeysByPhase.get(phase.name) ?? EMPTY_SET;
		for (const task of phase.tasks) lines.push(`  ${formatTaskLine(task, theme, completionKeys, frame)}`);
	}
	return lines.join("\n");
}

function getTextContent(result: AgentToolResult<TodoToolDetails>): string {
	return result.content
		.filter(
			(content): content is { type: "text"; text: string } =>
				content.type === "text" && typeof content.text === "string",
		)
		.map((content) => content.text)
		.join("\n");
}

export function registerTodoTool(pi: ExtensionAPI, accessors: TodoAccessors): void {
	// Registered so schema validation never rejects a todo call before the resolver sees it (the eval/MCP path);
	// every repair and inference happens in the resolver at execution, from the arguments that execute.
	registerToolArgumentValidator(TODO_PARAMS_SCHEMA, () => true);
	const tool: ToolDefinition<typeof TODO_PARAMS_SCHEMA, TodoToolDetails, unknown> = {
		name: "todo",
		runs: "brain",
		sessionBound: true,
		workspaceEffect: "read",
		label: "Todo",
		description: TODO_TOOL_DESCRIPTION,
		promptSnippet: "Track phased tasks with one op-based todo tool; reference tasks by their exact content.",
		fullPromptGuidelines: [
			"Use one todo operation at a time, batched with the real work; never end a turn with a todo call as its only tool call.",
			"Reference tasks and phases by their exact content/name; use view when the text is uncertain.",
			"Mark work done immediately and use drop for tasks that are no longer needed.",
		],
		parameters: TODO_PARAMS_SCHEMA,
		executionMode: "sequential",
		async execute(toolCallId, params, _signal, _onUpdate, ctx): Promise<AgentToolResult<TodoToolDetails>> {
			accessors.noteExecuted?.(toolCallId);
			const previousPhases = clonePhases(accessors.getCurrentPhases());
			const previousAsk = accessors.getCurrentAsk();
			const resolved = resolveTodoCall(params, previousPhases);
			if (resolved.kind === "refused") {
				throw new Error(formatSummary(previousPhases, [resolved.reason], true, previousAsk));
			}
			const entry = { op: resolved.op };
			const corrections = resolved.notes;
			const readOnly = resolved.op === "view";
			const nextPhases = resolved.phases;
			const completedTasks = readOnly ? [] : getCompletionTransitions(previousPhases, nextPhases);
			// Only a list-creating call re-anchors the ask; every other op keeps it.
			const createsList =
				entry.op === "init" || (entry.op === "append" && previousPhases.every((phase) => phase.tasks.length === 0));
			const ask = createsList
				? (captureListAsk(await ctx.sessionManager.getBranch(), Date.now()) ?? previousAsk)
				: previousAsk;
			if (!readOnly) {
				pi.appendEntry(TODO_STATE_ENTRY_TYPE, {
					schema: "v2",
					phases: clonePhases(nextPhases),
					...(ask ? { ask } : {}),
				} satisfies TodoStateEntry);
				accessors.setCurrentPhases(clonePhases(nextPhases));
				accessors.setCurrentAsk(ask);
				accessors.syncWidget(ctx, completedTasks);
			}

			const details: TodoToolDetails = {
				op: entry.op,
				phases: clonePhases(nextPhases),
				storage: ctx.sessionManager.getSessionFile() ? "session" : "memory",
			};
			if (ask) details.ask = ask;
			if (corrections.length > 0) details.corrections = [...corrections];
			if (completedTasks.length > 0) details.completedTasks = completedTasks;
			// A chat surface posts replies to a conversation, which has no handoff block to cue (senpi#2398).
			const surface = ctx.getSystemPromptOptions?.().surface ?? resolvePromptSurface(process.env);
			// The cue must name the handoff block the session's prompt defines: the GPT block presets
			// cue their outcome-first block, the compact GPT-6 core defines no block to cue, and every
			// other core keeps the default Ask / For you cue (senpi#6977).
			const cue = formatHandoffCue(
				readOnly || surface === "chat" ? undefined : handoffMomentOf(previousPhases, nextPhases, createsList),
				presetHandoffCueKind(resolveActivePresetName(ctx), ctx.model),
			);
			const summary = formatTodoSummaries(nextPhases, [], readOnly, ask);
			const prefix = corrections.length > 0 ? `${corrections.join("\n")}\n\n` : "";
			const text = prefix + summary.full + cue;
			if (!readOnly && summary.full !== summary.receipt) {
				details.todoReceipt = todoReceipt(text, prefix + summary.receipt + cue);
			}

			return { content: [{ type: "text", text }], details };
		},
		renderCall(args, theme) {
			return new Text(theme.fg("toolTitle", theme.bold(renderCallLabel(args))), 0, 0);
		},
		renderResult(result, options, theme, context: ToolRenderContext<unknown, TodoParams>) {
			if (context.isError) {
				return new Text(theme.fg("toolOutput", getTextContent(result)), 0, 0);
			}
			const phases = result.details?.phases ?? [];
			const rendered = renderTodoPhases(
				phases,
				result.details?.completedTasks ?? [],
				options,
				context.args,
				result.details?.op,
				theme,
				context.spinnerFrame,
			);
			if (!rendered) return new Text(getTextContent(result) || "Todo list is empty.", 0, 0);
			const ask = result.details?.ask;
			// The in-progress row stays the bold Now line; a result without a captured ask renders as before.
			return new Text(ask ? `${theme.fg("dim", `Ask: ${ask.text}`)}\n${rendered}` : rendered, 0, 0);
		},
	};

	pi.registerTool(tool);
}
