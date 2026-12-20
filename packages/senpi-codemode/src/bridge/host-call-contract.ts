import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { EvalBindingScope, ExtensionAPI } from "@code-yeongyu/senpi";
import type { JsonValue } from "@earendil-works/pi-ai";
import { validateEncodedImageBytes } from "../tool/image-integrity.ts";
import { validateDisplayImage } from "../tool/image.ts";
import { withNestedToolDeadline } from "../tool/nested-tool-deadline.ts";

export const BINDING_CALL = "__eval_binding__";
const JSON_BYTES = 1024 * 1024;
const IMAGE_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 55_000; // Leave room for the Python bridge's 60s socket deadline.

type BindingHost = Partial<Pick<ExtensionAPI, "dispatchEvalBinding" | "getEvalBindings">>;
export interface BindingCell {
	readonly scope: EvalBindingScope;
	readonly host: BindingHost;
	readonly token: string;
}

export class HostCallContractError extends Error {
	readonly code:
		| "host_call_unknown"
		| "host_call_stale_scope"
		| "host_call_cancelled"
		| "host_call_invalid_json"
		| "host_call_result_too_large"
		| "host_call_invalid_image";
	constructor(code: HostCallContractError["code"]) {
		super(code);
		this.name = "HostCallContractError";
		this.code = code;
	}
}

/** An epoch, not just a numeric turn: a later prompt can start at turn zero again. */
export class BindingSession {
	readonly #host: BindingHost;
	#turn = new AbortController();
	#turnIndex = 0;
	#generation = 0;
	#sessionId = "";
	constructor(host: BindingHost) {
		this.#host = host;
	}
	start(sessionId: string, generation: number): void {
		this.#sessionId = sessionId;
		this.#generation = generation;
		this.beginTurn(0);
	}
	beginTurn(index: number): void {
		if (!this.#sessionId) return;
		this.#turn.abort(new HostCallContractError("host_call_stale_scope"));
		this.#turn = new AbortController();
		this.#turnIndex = index;
	}
	close(): void {
		this.#sessionId = "";
		this.#turn.abort(new HostCallContractError("host_call_stale_scope"));
	}
	bind(cellId: string, signal: AbortSignal): BindingCell {
		return {
			host: this.#host,
			token: randomUUID(),
			scope: {
				sessionId: this.#sessionId,
				generation: this.#generation,
				cellId,
				turnIndex: this.#turnIndex,
				scopeId: randomUUID(),
				signal: AbortSignal.any([this.#turn.signal, signal]),
			},
		};
	}
}

// Bound traversal before stringifying: a binding may return shared subtrees or a cycle.
function checkedJson(value: unknown, overflow: HostCallContractError["code"]): JsonValue {
	let remaining = JSON_BYTES;
	function visit(item: unknown, depth: number): item is JsonValue {
		remaining -= typeof item === "string" ? item.length + 2 : 1;
		if (remaining < 0) throw new HostCallContractError(overflow);
		if (depth > 64) return false;
		if (item === null || typeof item === "string" || typeof item === "boolean") return true;
		if (typeof item === "number") return Number.isFinite(item);
		if (typeof item !== "object") return false;
		if (Array.isArray(item)) {
			for (const child of item) if (!visit(child, depth + 1)) return false;
			return true;
		}
		const proto = Object.getPrototypeOf(item);
		if (proto !== null && proto !== Object.prototype) return false;
		for (const key in item) {
			if (!Object.hasOwn(item, key)) continue;
			remaining -= key.length + 3;
			if (!visit(Reflect.get(item, key), depth + 1)) return false;
		}
		return true;
	}
	if (!visit(value, 0)) throw new HostCallContractError("host_call_invalid_json");
	if (Buffer.byteLength(JSON.stringify(value)) > JSON_BYTES) throw new HostCallContractError(overflow);
	return value;
}

function bounded(value: unknown): JsonValue {
	if (typeof value === "object" && value !== null && "type" in value && value.type === "image") {
		if (!("data" in value) || typeof value.data !== "string" || !("mimeType" in value))
			throw new HostCallContractError("host_call_invalid_image");
		if (value.data.length > IMAGE_BYTES) throw new HostCallContractError("host_call_result_too_large");
		const image = validateDisplayImage(value.data);
		if (
			"reason" in image ||
			image.mimeType !== value.mimeType ||
			validateEncodedImageBytes(Buffer.from(image.data, "base64"), image.mimeType) !== undefined
		)
			throw new HostCallContractError("host_call_invalid_image");
		return { type: "image", ...image };
	}
	return checkedJson(value, "host_call_result_too_large");
}

/** The transport carries only the opaque run token. Never merge kernel input into the host-issued scope. */
export async function dispatchBinding(
	cell: BindingCell | undefined,
	token: string | undefined,
	args: unknown,
	transport: AbortSignal | undefined,
): Promise<JsonValue> {
	if (!cell || !cell.scope.sessionId || !cell.scope.cellId || cell.scope.generation < 1 || token !== cell.token)
		throw new HostCallContractError("host_call_stale_scope");
	const { host, scope } = cell;
	const parent = transport === undefined ? scope.signal : AbortSignal.any([scope.signal, transport]);
	if (parent.aborted) throw cancellation(parent);
	if (
		typeof args !== "object" ||
		args === null ||
		!("name" in args) ||
		typeof args.name !== "string" ||
		!host.dispatchEvalBinding ||
		!host.getEvalBindings?.().some((binding) => binding.name === args.name)
	)
		throw new HostCallContractError("host_call_unknown");
	const { name } = args;
	if (!("input" in args)) throw new HostCallContractError("host_call_invalid_json");
	const input = checkedJson(args.input, "host_call_invalid_json");
	const dispatch = host.dispatchEvalBinding.bind(host);
	// Only the host sets the deadline. A binding may ignore abort, so stop waiting independently.
	return await withNestedToolDeadline(
		BINDING_CALL,
		undefined,
		parent,
		async (signal) => {
			const stopped = Promise.withResolvers<never>();
			const abort = () => stopped.reject(cancellation(signal));
			signal.addEventListener("abort", abort, { once: true });
			try {
				const result = await Promise.race([dispatch(name, input, { ...scope, signal }), stopped.promise]);
				if (signal.aborted) throw cancellation(signal);
				return bounded(result);
			} finally {
				signal.removeEventListener("abort", abort);
			}
		},
		TIMEOUT_MS,
	);
}

function cancellation(signal: AbortSignal): HostCallContractError {
	return signal.reason instanceof HostCallContractError
		? signal.reason
		: new HostCallContractError("host_call_cancelled");
}
