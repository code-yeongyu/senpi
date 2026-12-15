import type { AssistantMessage } from "@earendil-works/pi-ai";

/** Adjacent blocks share one clock, including timed blocks with no visible text. */
export function readThinkingRun(content: AssistantMessage["content"], start: number) {
	const bodies: string[] = [];
	let first = Number.POSITIVE_INFINITY;
	let last = Number.NEGATIVE_INFINITY;
	let active = false;
	let next = start;
	for (; next < content.length; next++) {
		const block = content[next];
		if (block.type !== "thinking") break;
		const body = block.thinking.trim();
		if (body) bodies.push(body);
		if (block.startedAt === undefined) continue;
		first = Math.min(first, block.startedAt);
		if (block.endedAt === undefined) active = true;
		else last = Math.max(last, block.endedAt);
	}
	const duration = active || first === Number.POSITIVE_INFINITY ? undefined : Math.max(0, last - first);
	return {
		next,
		body: bodies.join("\n\n"),
		active,
		duration,
		compact: duration !== undefined && duration < 1_000,
	};
}
