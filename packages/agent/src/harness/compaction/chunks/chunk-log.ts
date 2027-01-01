import { buildChunk, type BudgetConfig, type Chunk, enforce, type Slots } from "./chunk-core.ts";

const utf8ByteLength = (text: string): number => new TextEncoder().encode(text).byteLength;
const equalBytes = (left: Uint8Array, right: Uint8Array): boolean =>
	left.length === right.length && left.every((value, index) => value === right[index]);

export interface ChunkRecord extends Chunk {
	readonly text: string;
	readonly offset: number;
	readonly length: number;
	readonly sha256: string;
}
export interface ChunkLog {
	readonly schema: "senpi.compaction.chunk-log.v1";
	readonly nextSeq: number;
	readonly chunks: readonly ChunkRecord[];
	readonly evicted: readonly string[];
}
export const hashText = (text: string): string => {
	// Browser-safe deterministic integrity token. The coding-agent implementation
	// uses SHA-256; the harness only needs a stable tamper detector and must remain
	// importable in browser/Durable Object builds.
	let hash = 0xcbf29ce484222325n;
	for (const byte of new TextEncoder().encode(text)) {
		hash ^= BigInt(byte);
		hash = BigInt.asUintN(64, hash * 0x100000001b3n);
	}
	return hash.toString(16).padStart(16, "0").repeat(4);
};
export const renderChunk = (chunk: Chunk): string => {
	const lines: string[] = [];
	if (chunk.anchor) lines.push(`<original-request>\n${chunk.anchor}\n</original-request>`);
	if (chunk.goal.length) lines.push(`## Goal\n${chunk.goal.map((x) => `- ${x.text}`).join("\n")}`);
	if (chunk.decisions.length)
		lines.push(
			`## Decisions\n${chunk.decisions.map((x) => `- ${x.key}: ${x.decision ?? x.value ?? ""}${x.why ? ` (${x.why})` : ""} (seq ${x.seq})`).join("\n")}`,
		);
	if (chunk.facts.length) lines.push(`## Facts\n${chunk.facts.map((x) => `- ${x.text}`).join("\n")}`);
	if (chunk.done.length) lines.push(`## Done\n${chunk.done.map((x) => `- ${x.id}`).join("\n")}`);
	if (chunk.todo.length) lines.push(`## Todo\n${chunk.todo.map((x) => `- ${x.id}: ${x.text ?? x.id}`).join("\n")}`);
	if (chunk.forbidden.length) lines.push(`## Forbidden\n${chunk.forbidden.map((x) => `- ${x.text}`).join("\n")}`);
	if (chunk.opaque.length) lines.push(`## Opaque\n${chunk.opaque.map((x) => x.text).join("\n")}`);
	if (chunk.evicted) lines.push(`Evicted by the size cap: ${chunk.evicted} items, kept in the session file.`);
	return lines.join("\n\n");
};
export const renderLog = (log: ChunkLog): string => log.chunks.map((chunk) => chunk.text).join("\n\n");

/** Adopt a pre-chunk-log summary without sending it through a model. */
export const adoptLegacySummary = (summary: string): ChunkLog => {
	const chunk: Chunk = buildChunk(
		1,
		{ goal: [], decisions: [], facts: [], done: [], todo: [], forbidden: [], opaque: [summary] },
		"",
	);
	const text = summary;
	return {
		schema: "senpi.compaction.chunk-log.v1",
		nextSeq: 2,
		chunks: [{ ...chunk, text, offset: 0, length: utf8ByteLength(text), sha256: hashText(text) }],
		evicted: [],
	};
};
export const createChunkLog = (slots: Slots, anchor: string, seq = 1): ChunkLog => {
	const chunk = buildChunk(seq, slots, anchor);
	const text = renderChunk(chunk);
	return {
		schema: "senpi.compaction.chunk-log.v1",
		nextSeq: seq + 1,
		chunks: [{ ...chunk, text, offset: 0, length: utf8ByteLength(text), sha256: hashText(text) }],
		evicted: [],
	};
};
export const appendChunkLog = (
	previous: ChunkLog | undefined,
	slots: Slots,
	anchor: string,
	budget: BudgetConfig,
	cost: (chunk: Chunk) => number,
	fileOps?: { readonly readFiles?: readonly string[]; readonly modifiedFiles?: readonly string[] },
): ChunkLog => {
	const seq = previous?.nextSeq ?? 1;
	const chunk = {
		...buildChunk(seq, slots, previous ? "" : anchor),
		...(fileOps?.readFiles ? { readFiles: [...fileOps.readFiles] } : {}),
		...(fileOps?.modifiedFiles ? { modifiedFiles: [...fileOps.modifiedFiles] } : {}),
	};
	const records = [
		...(previous?.chunks ?? []),
		{ ...chunk, text: renderChunk(chunk), offset: 0, length: 0, sha256: "" },
	];
	const enforced = enforce(records, budget, cost);
	let offset = 0;
	const chunks = enforced.log.map((item) => {
		const prior = previous?.chunks.find((candidate) => candidate.seq === item.seq);
		const sameShape =
			prior !== undefined &&
			(() => {
				const { text: _text, offset: _offset, length: _length, sha256: _sha256, ...priorShape } = prior;
				const {
					text: _itemText,
					offset: _itemOffset,
					length: _itemLength,
					sha256: _itemSha256,
					...itemShape
				} = item as ChunkRecord;
				return JSON.stringify(priorShape) === JSON.stringify(itemShape);
			})();
		const text = sameShape ? prior.text : renderChunk(item);
		const record = { ...item, text, offset, length: utf8ByteLength(text), sha256: hashText(text) };
		offset += utf8ByteLength(text) + 2;
		return record;
	});
	return {
		schema: "senpi.compaction.chunk-log.v1",
		nextSeq: seq + 1,
		chunks,
		evicted: [...(previous?.evicted ?? []), ...enforced.evicted],
	};
};
export const readChunkLog = (value: unknown, summary: string): ChunkLog | undefined => {
	if (
		!value ||
		typeof value !== "object" ||
		!("schema" in value) ||
		!("chunks" in value) ||
		value.schema !== "senpi.compaction.chunk-log.v1" ||
		!Array.isArray(value.chunks)
	)
		return undefined;
	const log = value as ChunkLog;
	if (log.chunks.length === 0 || !Number.isSafeInteger(log.nextSeq) || log.nextSeq < 1) return undefined;
	const summaryBytes = new TextEncoder().encode(summary);
	let offset = 0;
	let previousSeq = 0;
	for (let index = 0; index < log.chunks.length; index++) {
		const chunk = log.chunks[index];
		if (!chunk || chunk.seq <= previousSeq || chunk.lo > chunk.seq || chunk.offset !== offset) return undefined;
		if (hashText(chunk.text) !== chunk.sha256 || chunk.length !== utf8ByteLength(chunk.text)) return undefined;
		const bytes = new TextEncoder().encode(chunk.text);
		if (!equalBytes(summaryBytes.subarray(offset, offset + bytes.length), bytes)) return undefined;
		if (index < log.chunks.length - 1) {
			if (
				new TextDecoder().decode(summaryBytes.subarray(offset + bytes.length, offset + bytes.length + 2)) !== "\n\n"
			)
				return undefined;
			offset += bytes.length + 2;
		} else offset += bytes.length;
		previousSeq = chunk.seq;
	}
	if (offset !== summaryBytes.length || log.nextSeq <= previousSeq) return undefined;
	return log;
};
