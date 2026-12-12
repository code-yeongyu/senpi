import type { JsonObject, JsonValue, Tool } from "../types.ts";
import { validateToolArguments } from "../utils/validation.ts";
import type { RecoveryStreamParser } from "./protocols/anthropic-xml/recovery-stream.ts";
import type { StreamParserEvent } from "./types.ts";

const marker = "[Tool Call: ";
const header = /^\[Tool Call: ([\w.-]+) \(id: [^\s()[\]]+\)\]\r?\nArguments:[ \t]*/;
const maxLength = 64 * 1024;

function isArgumentObject(value: JsonValue): value is JsonObject {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A copied transcript is ambiguous until a normal stop confirms it is the entire suffix. */
export function createReplayRecoveryParser(tools: readonly Tool[]): RecoveryStreamParser {
	let lineStart = true;
	let pending = "";

	function literal(): StreamParserEvent[] {
		const text = pending;
		pending = "";
		return text ? [{ type: "text", text }] : [];
	}

	return {
		get inArguments() {
			return pending.length >= marker.length;
		},
		feed(delta) {
			let visible = "";
			for (const char of delta) {
				if (pending || (lineStart && char === "[")) {
					pending += char;
					if (pending.length > maxLength || (pending.length <= marker.length && !marker.startsWith(pending))) {
						visible += pending;
						pending = "";
					}
				} else {
					visible += char;
				}
				lineStart = char === "\n";
			}
			return visible ? [{ type: "text", text: visible }] : [];
		},
		interrupt() {
			lineStart = false;
			return literal();
		},
		finish() {
			const match = header.exec(pending);
			if (!match) return literal();
			const [prefix, name] = match;
			const matches = tools.filter((tool) => tool.name === name);
			if (matches.length !== 1) return literal();
			const json = pending.slice(prefix.length).trim();
			// The historical ID belongs to a different execution. Projection allocates a fresh one.
			const id = "replay";
			try {
				const args: JsonValue = JSON.parse(json);
				if (!isArgumentObject(args)) return literal();
				validateToolArguments(matches[0], { type: "toolCall", id, name, arguments: args });
				return [
					{ type: "toolcall_start", index: 0, name, id },
					{ type: "toolcall_delta", index: 0, argumentsDelta: json },
					{ type: "toolcall_end", index: 0, name, id, arguments: args },
				];
			} catch {
				return literal();
			}
		},
	};
}
