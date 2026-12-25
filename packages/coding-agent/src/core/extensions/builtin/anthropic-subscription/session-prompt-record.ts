import { statSync } from "node:fs";
import type { Context } from "@earendil-works/pi-ai";
import type { Options } from "./sdk-boundary.ts";
import { sessionSyncDigest } from "./session-sync.ts";
import { mapPiToolNameToSdk, resolveSdkTools } from "./tools.ts";

/** A digest of each tool's text (description and parameters), by the name Claude Code gives the tool. */
type ToolTexts = Readonly<Record<string, string>>;

/**
 * What Claude Code recorded in a conversation's transcript and sends again on every resume. The record keeps the cached
 * prefix when a tool comes or goes: an added tool is announced at the end of the conversation, a removed one stays in
 * the list. It also keeps a text that has changed since, so the lineage has to know which texts are in it.
 */
export type PromptRecord = {
	/** False once a recorded text changed. It stays false: a later query that reads the record brings the old text back. */
	readonly inUse: boolean;
	/** The tools of the first request. A query with `snapshot: false` sends the current ones instead. */
	readonly tools: ToolTexts;
	/**
	 * The tools announced later. Claude Code sends these as recorded even with `snapshot: false`. A fork may have cut off
	 * an announcement; the tool still counts here, which can only cost a new transcript, never send an old text.
	 */
	readonly announcedTools: ToolTexts;
	/** The tools of the first request that are gone, although the sent list still has them. */
	readonly goneTools: readonly string[];
	/** What the model was last told about a tool: true when it is gone, false when it is back. */
	readonly toldTools: Readonly<Record<string, boolean>>;
};

const TOOL_TEXT_DIGEST_LENGTH = 16;

function textDigest(value: unknown): string {
	return sessionSyncDigest(value).slice(0, TOOL_TEXT_DIGEST_LENGTH);
}

/** Claude Code writes the text of its built-in tools itself, for the model it runs and in the version it is. */
function builtInToolText(modelId: string, executable: string | undefined): string {
	const file = executable === undefined ? undefined : statSync(executable, { throwIfNoEntry: false });
	return textDigest([modelId, executable, file?.size, file?.mtimeMs]);
}

export function currentToolTexts(options: Options, context: Context, modelId: string): ToolTexts {
	const builtInTools = Array.isArray(options.tools) ? options.tools : [];
	const builtIn = builtInToolText(modelId, options.pathToClaudeCodeExecutable);
	const { customTools, customToolNameToSdk } = resolveSdkTools(context);
	return Object.fromEntries([
		...builtInTools.map((name) => [name, builtIn]),
		...customTools.map((tool) => [
			mapPiToolNameToSdk(tool.name, customToolNameToSdk),
			textDigest([tool.description, tool.parameters]),
		]),
	]);
}

/**
 * Whether senpi gives every text Claude Code would record, so that it sees each change. It does not see the system
 * prompt of preset mode, nor the tools Claude Code loads itself: MCP servers of its setting sources, claude.ai connectors.
 */
export function givesEveryRecordedText({ systemPrompt, settings, settingSources }: Options): boolean {
	const connectorsOff = typeof settings === "object" && settings.disableClaudeAiConnectors === true;
	return typeof systemPrompt === "string" && settingSources?.length === 0 && connectorsOff;
}

export function newPromptRecord(tools: ToolTexts): PromptRecord {
	return { inUse: true, tools, announcedTools: {}, goneTools: [], toldTools: {} };
}

/**
 * How a changed tool text reaches the model: `requery` needs a query that ignores the record, `reseed` a new
 * transcript, because no query option replaces the text of an announced tool.
 */
export function changedToolTextRemedy(
	record: PromptRecord | undefined,
	current: ToolTexts,
): "requery" | "reseed" | undefined {
	if (record === undefined) return undefined;
	const changed = (recorded: ToolTexts) =>
		Object.entries(recorded).some(([name, text]) => current[name] !== undefined && current[name] !== text);
	if (changed(record.announcedTools)) return "reseed";
	return record.inUse && changed(record.tools) ? "requery" : undefined;
}

/**
 * The record as the next query on the same lineage leaves it. A lineage without one stays without one.
 * `otherTextChanged` says that the system prompt changed, or that senpi no longer sees every recorded text.
 */
export function nextPromptRecord(
	record: PromptRecord | undefined,
	otherTextChanged: boolean,
	current: ToolTexts,
): PromptRecord | undefined {
	if (record === undefined) return undefined;
	const isGone = (name: string) => current[name] === undefined;
	if (!record.inUse || otherTextChanged || changedToolTextRemedy(record, current) !== undefined)
		return { ...record, inUse: false, goneTools: Object.keys(record.toldTools).filter(isGone) };
	const announced = Object.entries(current).filter(([name]) => record.tools[name] === undefined);
	return {
		...record,
		announcedTools: { ...record.announcedTools, ...Object.fromEntries(announced) },
		goneTools: Object.keys(record.tools).filter(isGone),
	};
}

/** The record once the notice is out. It stays in the transcript, answered or not, and a fork says all of it again. */
export function toldPromptRecord(record: PromptRecord | undefined): PromptRecord | undefined {
	if (record === undefined) return undefined;
	const { goneTools, toldTools } = record;
	const names = [...Object.keys(toldTools), ...goneTools];
	return { ...record, toldTools: Object.fromEntries(names.map((name) => [name, goneTools.includes(name)])) };
}

function goneToolsNotice({ goneTools, toldTools }: PromptRecord, forked: boolean): string {
	const gone = goneTools.filter((name) => forked || toldTools[name] !== true);
	const back = Object.keys(toldTools).filter((name) => !goneTools.includes(name) && (forked || toldTools[name]));
	return [
		...(gone.length > 0 ? [`These tools are no longer available. Do not call them: ${gone.join(", ")}`] : []),
		...(back.length > 0 ? [`These tools are available again: ${back.join(", ")}`] : []),
	].join("\n");
}

/**
 * Tells the model which tools of the first request are gone. Claude Code tells it only about announced tools. The
 * context of a prompt hook goes to the end of the conversation, so the cached prefix stays. A fork may have cut off
 * the turn that told it, so a forked query says all of it again.
 */
export function withGoneToolsNotice(options: Options, record: PromptRecord | undefined, forked: boolean): Options {
	let notice = record === undefined ? "" : goneToolsNotice(record, forked);
	if (notice === "") return options;
	const tellOnce = async () => {
		const additionalContext = notice;
		notice = "";
		if (additionalContext === "") return {};
		return { hookSpecificOutput: { hookEventName: "UserPromptSubmit" as const, additionalContext } };
	};
	return { ...options, hooks: { ...options.hooks, UserPromptSubmit: [{ hooks: [tellOnce] }] } };
}
