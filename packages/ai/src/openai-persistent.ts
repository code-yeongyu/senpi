import type { ResponseCreateParamsStreaming } from "openai/resources/responses/responses.js";
import { isRequestRefusal } from "./utils/tool-choice-fallback.ts";

// Hosted by Responses, not calls for the agent to execute (senpi#9837).
// https://developers.openai.com/api/docs/guides/persistent-reasoning#read-timing-items
export type TimingItem = { readonly id: string } & (
	| { readonly type: "reasoning_deadline"; readonly deadline: string; readonly reason: string }
	| { readonly type: "current_time_reminder"; readonly current_time: string }
	| { readonly type: "clock_call"; readonly call_id: string }
	| { readonly type: "clock_call_output"; readonly call_id: string; readonly output: string }
);

export function isTimingItem(value: unknown): value is TimingItem {
	if (!value || typeof value !== "object" || !("type" in value) || !("id" in value) || typeof value.id !== "string")
		return false;
	switch (value.type) {
		case "reasoning_deadline":
			return (
				"deadline" in value &&
				typeof value.deadline === "string" &&
				"reason" in value &&
				typeof value.reason === "string"
			);
		case "current_time_reminder":
			return "current_time" in value && typeof value.current_time === "string";
		case "clock_call":
			return "call_id" in value && typeof value.call_id === "string";
		case "clock_call_output":
			return (
				"call_id" in value &&
				typeof value.call_id === "string" &&
				"output" in value &&
				typeof value.output === "string"
			);
		default:
			return false;
	}
}

export function usesPersistentReasoning(params: ResponseCreateParamsStreaming): boolean {
	const reasoning = params.reasoning;
	if (!reasoning || !("experimental" in reasoning)) return false;
	const experimental = reasoning.experimental;
	return typeof experimental === "object" && experimental !== null && "persistent" in experimental;
}

/** An indexed error must point to the hosted clock, not a similarly named function or schema field. */
function targetsClock(params: ResponseCreateParamsStreaming, param: string): boolean {
	const match = /^(tool_choice\.)?tools(?:\[(\d+)\]|\.(\d+))(?:\.type)?$/.exec(param);
	if (!match) return false;
	const choice = params.tool_choice;
	const tools = match[1]
		? typeof choice === "object" && choice?.type === "allowed_tools"
			? choice.tools
			: undefined
		: params.tools;
	return tools?.[Number(match[2] ?? match[3])]?.type === "clock";
}

export function rejectsPersistentSetting(params: ResponseCreateParamsStreaming, error: Error): boolean {
	const param = "param" in error && typeof error.param === "string" ? error.param : "";
	const code = "code" in error && typeof error.code === "string" ? error.code : "";
	// Gateways often list valid tools after the offending value. A function schema can also
	// contain a field named "clock"; neither is a rejection of the hosted tool.
	const message = error.message.split(/supported values|allowed values|expected one of/i)[0] ?? "";
	const detail = `${code} ${message}`;
	if (/deadline[_ ](?:exceeded|expired)|expired deadline/i.test(detail)) return false;
	if (
		!/unknown|unrecognized|unsupported|not (?:currently )?(?:supported|available|allowed)|does not support|invalid[ _]value/i.test(
			detail,
		)
	)
		return false;
	if (param) {
		return /^reasoning\.experimental(?:\.persistent(?:\.deadline)?)?$/.test(param) || targetsClock(params, param);
	}
	const rejectsMode = /\breasoning\.experimental\b|\bpersistent (?:reasoning|mode)\b/i.test(message);
	const rejectsClock =
		/\bclock tool\b|\b(?:tool(?: type)?|value)[:\s]+['"`]?clock\b|\bclock\b (?:is )?(?:unsupported|not supported)/i.test(
			message,
		);
	return rejectsMode || (rejectsClock && !!params.tools?.some((tool: { type: string }) => tool.type === "clock"));
}

/** Only an admission refusal, never a deadline expiry, a transport failure or a partially served turn. */
export function persistentFallback(
	params: ResponseCreateParamsStreaming,
	error: unknown,
	max: string | null = "max",
): ResponseCreateParamsStreaming | undefined {
	if (!max || !usesPersistentReasoning(params) || !(error instanceof Error)) return undefined;
	if (!isRequestRefusal(error) && !("status" in error && error.status === 422)) return undefined;
	if (!rejectsPersistentSetting(params, error)) return undefined;

	// Work on the final payload so a retry neither re-runs hooks nor widens the allowed tools.
	const fallback = { ...params };
	fallback.reasoning = {
		effort: max as NonNullable<typeof params.reasoning>["effort"],
		summary: params.reasoning?.summary,
	};
	if (Array.isArray(params.input)) fallback.input = params.input.filter((item) => !isTimingItem(item));
	fallback.tools = params.tools?.filter((tool: { type: string }) => tool.type !== "clock");
	if (!fallback.tools?.length) delete fallback.tools;
	const choice = params.tool_choice;
	if (typeof choice === "object" && choice?.type === "allowed_tools") {
		const tools = choice.tools.filter((tool) => tool.type !== "clock");
		fallback.tool_choice = tools.length ? { ...choice, tools } : "none";
	}
	return fallback;
}
