/**
 * Kimi K3 reads a JSON Schema property named `required` as the schema-level `required` array and
 * calls the tool with no arguments (senpi#9855, also senpi#9850 for the built-in ask-user tool).
 * MCP server tools may publish such a parameter; senpi cannot rename it at the source.
 *
 * Fix: for every object in the tool's input schema that has a property whose name is exactly
 * `"required"`, rename that property to a collision-free alias before the schema is sent to any
 * Kimi K3 model, and translate the alias back to the original name in `prepareArguments` before
 * the MCP server receives the call. The rename is applied only when the active model is Kimi K3;
 * other models receive the schema as the server published it.
 *
 * Alias choice: "mcp_required". If that name is already a sibling property of "required" in the
 * same object, we append underscores until it is free ("mcp_required_", "mcp_required__", ...).
 */

import { Type } from "typebox";
import type { TSchema } from "typebox";

/** The base alias used when renaming a property named `required`. */
const ALIAS_BASE = "mcp_required";
/** The parameter name that triggers the rename. */
const RESERVED = "required";

type JsonSchema = Record<string, unknown>;

function isRecord(value: unknown): value is JsonSchema {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns a name that equals `base` with trailing underscores appended until it
 * does not appear among `siblings`.
 */
function collisionFreeAlias(base: string, siblings: ReadonlySet<string>): string {
	let candidate = base;
	while (siblings.has(candidate)) candidate += "_";
	return candidate;
}

/**
 * Returns the collision-free alias for the `"required"` property inside
 * `properties`, or `undefined` when there is no property named `"required"`.
 */
function aliasForObject(schema: JsonSchema): string | undefined {
	const { properties } = schema;
	if (!isRecord(properties) || !(RESERVED in properties)) return undefined;
	const siblings = new Set(Object.keys(properties));
	return collisionFreeAlias(ALIAS_BASE, siblings);
}

/**
 * Clone `schema`, recursively renaming every property whose key is `"required"`
 * inside every `properties` object to a collision-free alias. Also updates each
 * schema's `required` array to reference the new name.
 *
 * Returns `undefined` when the schema contains no such property (fast path for
 * the common case).
 */
export function renameRequiredInSchema(schema: unknown): JsonSchema | undefined {
	if (!isRecord(schema)) return undefined;
	return renameInRecord(schema);
}

function renameInRecord(schema: JsonSchema): JsonSchema | undefined {
	const alias = aliasForObject(schema);
	let changed = false;

	// Build updated properties when needed.
	const originalProperties = isRecord(schema.properties) ? schema.properties : undefined;
	let updatedProperties: JsonSchema | undefined;
	if (originalProperties !== undefined) {
		for (const [key, value] of Object.entries(originalProperties)) {
			const renamedChild = isRecord(value) ? renameInRecord(value) : undefined;
			if (alias !== undefined && key === RESERVED) {
				updatedProperties ??= { ...originalProperties };
				// Move the property to the alias key.
				delete updatedProperties[RESERVED];
				updatedProperties[alias] = renamedChild ?? value;
				changed = true;
			} else if (renamedChild !== undefined) {
				updatedProperties ??= { ...originalProperties };
				updatedProperties[key] = renamedChild;
				changed = true;
			}
		}
	}

	// Rename inside allOf / anyOf / oneOf / items / additionalProperties.
	let updatedAllOf: unknown[] | undefined;
	if (Array.isArray(schema.allOf)) {
		for (let i = 0; i < schema.allOf.length; i++) {
			const child = schema.allOf[i];
			const updated = isRecord(child) ? renameInRecord(child) : undefined;
			if (updated !== undefined) {
				updatedAllOf ??= [...schema.allOf];
				updatedAllOf[i] = updated;
				changed = true;
			}
		}
	}
	let updatedAnyOf: unknown[] | undefined;
	if (Array.isArray(schema.anyOf)) {
		for (let i = 0; i < schema.anyOf.length; i++) {
			const child = schema.anyOf[i];
			const updated = isRecord(child) ? renameInRecord(child) : undefined;
			if (updated !== undefined) {
				updatedAnyOf ??= [...schema.anyOf];
				updatedAnyOf[i] = updated;
				changed = true;
			}
		}
	}
	let updatedOneOf: unknown[] | undefined;
	if (Array.isArray(schema.oneOf)) {
		for (let i = 0; i < schema.oneOf.length; i++) {
			const child = schema.oneOf[i];
			const updated = isRecord(child) ? renameInRecord(child) : undefined;
			if (updated !== undefined) {
				updatedOneOf ??= [...schema.oneOf];
				updatedOneOf[i] = updated;
				changed = true;
			}
		}
	}
	let updatedItems: JsonSchema | undefined;
	if (isRecord(schema.items)) {
		updatedItems = renameInRecord(schema.items);
		if (updatedItems !== undefined) changed = true;
	}
	let updatedAdditional: JsonSchema | undefined;
	if (isRecord(schema.additionalProperties)) {
		updatedAdditional = renameInRecord(schema.additionalProperties);
		if (updatedAdditional !== undefined) changed = true;
	}

	// Update the JSON Schema `required` array when this object had a property renamed.
	let updatedRequired: string[] | undefined;
	if (alias !== undefined && Array.isArray(schema.required)) {
		if ((schema.required as unknown[]).includes(RESERVED)) {
			updatedRequired = (schema.required as unknown[]).map((name) => (name === RESERVED ? alias : name)) as string[];
			changed = true;
		}
	}

	if (!changed) return undefined;

	return {
		...schema,
		...(updatedProperties !== undefined ? { properties: updatedProperties } : {}),
		...(updatedRequired !== undefined ? { required: updatedRequired } : {}),
		...(updatedAllOf !== undefined ? { allOf: updatedAllOf } : {}),
		...(updatedAnyOf !== undefined ? { anyOf: updatedAnyOf } : {}),
		...(updatedOneOf !== undefined ? { oneOf: updatedOneOf } : {}),
		...(updatedItems !== undefined ? { items: updatedItems } : {}),
		...(updatedAdditional !== undefined ? { additionalProperties: updatedAdditional } : {}),
	};
}

/**
 * Translate arguments that arrive under alias names back to the original `"required"` name.
 * Also handles nested objects whose schema was renamed. Returns the same object reference
 * when no aliased key is present (fast path).
 *
 * @param args - Raw arguments from the model call.
 * @param schema - The *original* (un-renamed) JSON Schema of the tool's input.
 */
export function translateRequiredArgs(args: unknown, schema: unknown): unknown {
	if (!isRecord(args) || !isRecord(schema)) return args;
	return translateInRecord(args, schema);
}

function translateInRecord(args: JsonSchema, schema: JsonSchema): JsonSchema {
	const alias = aliasForObject(schema);
	if (alias === undefined) {
		// No renaming in this object, but nested objects might have one.
		return translateChildren(args, schema);
	}
	const originalProperties = isRecord(schema.properties) ? schema.properties : undefined;

	// Check whether the alias key is present in the args.
	const hasAlias = alias in args;
	const hasOriginal = RESERVED in args;

	let result: JsonSchema = args;
	if (hasAlias && !hasOriginal) {
		// Model used the alias: translate back to `required`.
		result = { ...args, [RESERVED]: args[alias] };
		delete (result as JsonSchema)[alias];
	}
	// Either way, recurse into child objects whose schema may also have renamed properties.
	if (originalProperties === undefined) return result;
	let changed = result !== args;
	for (const [key, childSchema] of Object.entries(originalProperties)) {
		const argKey = key === RESERVED ? (hasAlias && !hasOriginal ? RESERVED : key) : key;
		const childArg = result[argKey];
		if (!isRecord(childArg) || !isRecord(childSchema)) continue;
		const translated = translateInRecord(childArg, childSchema);
		if (translated !== childArg) {
			if (!changed) {
				result = { ...result };
				changed = true;
			}
			result[argKey] = translated;
		}
	}
	return result;
}

/**
 * Recurse into args whose schema has no top-level renamed property but whose
 * nested schemas may.
 */
function translateChildren(args: JsonSchema, schema: JsonSchema): JsonSchema {
	const originalProperties = isRecord(schema.properties) ? schema.properties : undefined;
	if (originalProperties === undefined) return args;
	let result: JsonSchema = args;
	let changed = false;
	for (const [key, childSchema] of Object.entries(originalProperties)) {
		const childArg = args[key];
		if (!isRecord(childArg) || !isRecord(childSchema)) continue;
		const translated = translateInRecord(childArg, childSchema);
		if (translated !== childArg) {
			if (!changed) {
				result = { ...args };
				changed = true;
			}
			result[key] = translated;
		}
	}
	return result;
}

/**
 * Returns a TypeBox schema with every `"required"`-named property renamed to a
 * collision-free alias, or the original schema when no rename is needed.
 *
 * The returned schema is wrapped in `Type.Unsafe` to preserve the TypeBox
 * infrastructure the MCP layer uses.
 */
export function kimiSafeSchema(original: TSchema): TSchema {
	const rawSchema: unknown = original;
	if (!isRecord(rawSchema)) return original;
	const renamed = renameInRecord(rawSchema);
	if (renamed === undefined) return original;
	return Type.Unsafe<unknown>(renamed);
}
