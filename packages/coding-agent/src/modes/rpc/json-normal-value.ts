import { isBigIntObject, isBooleanObject, isNumberObject, isStringObject } from "node:util/types";
import { jsonNormalValue } from "./jsonl.ts";

export interface NormalizeJsonValueOptions {
	/**
	 * Whether `changed` reports that the walk rewrote something. When false the walk skips the per-key
	 * property-descriptor, prototype and extra-own-key checks (a getter still runs once through the read)
	 * and `changed` is always false. The normalized value, and so the line serialized from it, is the same.
	 */
	readonly trackChanged?: boolean;
}

/** JSON.stringify's value semantics, without serializing or parsing a record. */
export function normalizeJsonValue(
	input: unknown,
	options: NormalizeJsonValueOptions = {},
): { value: unknown; changed: boolean } {
	const trackChanged = options.trackChanged !== false;
	const ancestors = new Set<object>();
	let changed = false;
	const visit = (input: unknown, key: string): unknown => {
		let value = input;
		if ((typeof value === "object" && value !== null) || typeof value === "function" || typeof value === "bigint") {
			const toJSON = (value as { toJSON?: (key: string) => unknown }).toJSON;
			if (typeof toJSON === "function") {
				value = toJSON.call(value, key);
				if (trackChanged) changed = true;
			}
		}
		if (typeof value === "object" && value !== null) {
			if (isNumberObject(value)) {
				value = +(value as unknown as number);
				if (trackChanged) changed = true;
			} else if (isStringObject(value)) {
				value = String(value);
				if (trackChanged) changed = true;
			} else if (isBooleanObject(value)) {
				value = Boolean.prototype.valueOf.call(value);
				if (trackChanged) changed = true;
			} else if (isBigIntObject(value)) {
				throw new TypeError("Do not know how to serialize a BigInt");
			}
		}
		if (typeof value === "bigint") throw new TypeError("Do not know how to serialize a BigInt");
		if (typeof value === "number") {
			const normalized = Number.isFinite(value) ? (Object.is(value, -0) ? 0 : value) : null;
			if (trackChanged && !Object.is(normalized, value)) changed = true;
			return normalized;
		}
		if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
			if (trackChanged) changed = true;
			return undefined;
		}
		if (typeof value !== "object" || value === null) return value;
		if (ancestors.has(value)) throw new TypeError("Converting circular structure to JSON");
		ancestors.add(value);
		try {
			// A non-callable toJSON getter must not be read again by later serialization.
			if (trackChanged && "toJSON" in value) changed = true;
			if (Array.isArray(value)) {
				const array: unknown[] = [];
				const length = value.length;
				for (let index = 0; index < length; index++) {
					if (trackChanged) {
						const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
						if (!descriptor || descriptor.get) changed = true;
					}
					array.push(visit(value[index], String(index)) ?? null);
				}
				return array;
			}
			const result: Record<string, unknown> = {};
			const names = Object.keys(value);
			if (trackChanged) {
				if (Object.getPrototypeOf(value) !== Object.prototype || Reflect.ownKeys(value).length !== names.length)
					changed = true;
			}
			for (const name of names) {
				if (trackChanged && Object.getOwnPropertyDescriptor(value, name)?.get) changed = true;
				const child = visit((value as Record<string, unknown>)[name], name);
				if (child === undefined) continue;
				// A plain assignment would run the inherited __proto__ setter; every other key is a plain data property.
				if (name === "__proto__")
					Object.defineProperty(result, name, {
						value: child,
						enumerable: true,
						configurable: true,
						writable: true,
					});
				else result[name] = child;
			}
			return result;
		} finally {
			ancestors.delete(value);
		}
	};
	let value: unknown;
	try {
		value = visit(input, "");
	} catch (error) {
		// The recursive walk overflows the stack on a deep record; the explicit-stack walk has no depth limit (senpi#5702).
		if (!(error instanceof RangeError)) throw error;
		value = jsonNormalValue(input);
		if (value === undefined) throw new SyntaxError("JSON input has no representation");
		return { value, changed: true };
	}
	if (value === undefined) throw new SyntaxError("JSON input has no representation");
	return { value, changed };
}
