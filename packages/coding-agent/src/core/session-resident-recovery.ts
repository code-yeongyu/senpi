import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { transformJson } from "./session-resident-json.ts";
import { RESIDENT_STRING_PREFIX } from "./session-resident-store.ts";

/** The shortest string an idle release swaps for a token (`IDLE_TOOL_RESULT_MIN_LENGTH` in agent-session.ts). */
const SHORTEST_TOKENIZED_LENGTH = 4 * 1024;
const NEWLINE = 0x0a;

/**
 * The strings `ids` name, found in the session file by their content hash (senpi#9506). Synchronous, like the blob read
 * it stands in for: the readers of a tokenized message cannot wait. It runs only once blobs are lost, and ends at the
 * last string it needs. Undefined when the file cannot be read, so a later read tries again.
 */
export function recoverResidentStrings(
	sessionFile: string,
	ids: ReadonlySet<string>,
): ReadonlyMap<string, string> | undefined {
	let bytes: Buffer;
	try {
		bytes = readFileSync(sessionFile);
	} catch {
		return undefined;
	}
	const found = new Map<string, string>();
	const collect = (text: string): string => {
		if (text.length < SHORTEST_TOKENIZED_LENGTH) return text;
		const id = createHash("sha256").update(text, "utf8").digest("hex");
		if (ids.has(id)) found.set(id, text);
		return text;
	};
	for (let start = 0; start < bytes.length && found.size < ids.size;) {
		const newline = bytes.indexOf(NEWLINE, start);
		const end = newline === -1 ? bytes.length : newline;
		if (end - start >= SHORTEST_TOKENIZED_LENGTH) {
			let entry: unknown;
			try {
				entry = JSON.parse(bytes.toString("utf8", start, end));
			} catch {
				// A line still being written ends the file; its strings are in memory.
				entry = undefined;
			}
			if (entry !== undefined) transformJson(entry, collect);
		}
		start = end + 1;
	}
	return found;
}

const isToken = (value: unknown): boolean => typeof value === "string" && value.startsWith(RESIDENT_STRING_PREFIX);
const LOST_PICTURE = "[A picture was here. Its saved copy could not be read.]";
const LOST_TEXT = "[Text was here. Its saved copy could not be read.]";

/**
 * `messages` without any token that could not be resolved: a provider would refuse it as a picture and read it as text.
 * The originals keep their tokens, so a string that can be read again later comes back.
 */
export function withoutLostStrings(messages: AgentMessage[]): AgentMessage[] {
	let changed = false;
	const shown = messages.map((message) => {
		let lost = false;
		const note = (text: string): string => {
			if (!isToken(text)) return text;
			lost = true;
			return LOST_TEXT;
		};
		const parts = "content" in message && Array.isArray(message.content) ? message.content : undefined;
		const content = parts?.map((part) => {
			if (part.type !== "image" || !isToken(part.data)) return part;
			lost = true;
			return { type: "text" as const, text: LOST_PICTURE };
		});
		const copy = transformJson(content === undefined ? message : { ...message, content }, note);
		if (!lost) return message;
		changed = true;
		return copy as AgentMessage;
	});
	return changed ? shown : messages;
}
