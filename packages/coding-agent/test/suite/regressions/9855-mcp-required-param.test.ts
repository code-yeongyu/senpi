import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import {
	kimiSafeSchema,
	renameRequiredInSchema,
	translateRequiredArgs,
} from "../../../src/core/extensions/builtin/mcp/expose/kimi-safe-schema.ts";

// senpi#9855: Kimi K3 misinterprets a JSON Schema property named `required` as the schema-level
// `required` array and calls the tool with no arguments.  MCP servers can publish such a parameter
// and senpi cannot rename it at the source, so the fix renames it in the schema before the model
// sees it and translates it back in prepareArguments before the server call.

describe("renameRequiredInSchema (senpi#9855)", () => {
	it("returns undefined for a schema with no property named required", () => {
		const schema = { type: "object", properties: { value: { type: "string" } } };
		expect(renameRequiredInSchema(schema)).toBeUndefined();
	});

	it("renames a top-level property named required to mcp_required", () => {
		const schema = {
			type: "object",
			properties: {
				required: { type: "boolean", description: "Whether this field is mandatory" },
				name: { type: "string" },
			},
		};
		const result = renameRequiredInSchema(schema);
		if (result === undefined) throw new Error("expected a renamed schema");
		const props = Object.keys(result.properties as Record<string, unknown>);
		expect(props).toContain("mcp_required");
		expect(props).not.toContain("required");
		expect(props).toContain("name");
	});

	it("updates the required array when it lists the renamed property", () => {
		const schema = {
			type: "object",
			properties: {
				required: { type: "boolean" },
				name: { type: "string" },
			},
			required: ["required", "name"],
		};
		const result = renameRequiredInSchema(schema);
		if (result === undefined) throw new Error("expected a renamed schema");
		expect(result.required).toEqual(["mcp_required", "name"]);
	});

	it("leaves the required array unchanged when it does not list the renamed property", () => {
		const schema = {
			type: "object",
			properties: {
				required: { type: "boolean" },
				name: { type: "string" },
			},
			required: ["name"],
		};
		const result = renameRequiredInSchema(schema);
		if (result === undefined) throw new Error("expected a renamed schema");
		expect(result.required).toEqual(["name"]);
	});

	it("picks a collision-free alias when mcp_required is already a sibling property", () => {
		const schema = {
			type: "object",
			properties: {
				required: { type: "boolean" },
				mcp_required: { type: "string" },
			},
		};
		const result = renameRequiredInSchema(schema);
		if (result === undefined) throw new Error("expected a renamed schema");
		const props = Object.keys(result.properties as Record<string, unknown>);
		expect(props).not.toContain("required");
		// Should have used mcp_required_ (one extra underscore)
		expect(props).toContain("mcp_required_");
		expect(props).toContain("mcp_required");
	});

	it("renames required properties in nested objects recursively", () => {
		const schema = {
			type: "object",
			properties: {
				config: {
					type: "object",
					properties: {
						required: { type: "boolean" },
						label: { type: "string" },
					},
				},
			},
		};
		const result = renameRequiredInSchema(schema);
		if (result === undefined) throw new Error("expected a renamed schema");
		const config = (result.properties as Record<string, unknown>).config;
		if (typeof config !== "object" || config === null) throw new Error("expected config object");
		const nestedProps = Object.keys((config as Record<string, unknown>).properties as Record<string, unknown>);
		expect(nestedProps).toContain("mcp_required");
		expect(nestedProps).not.toContain("required");
	});

	it("returns undefined for non-object input", () => {
		expect(renameRequiredInSchema(null)).toBeUndefined();
		expect(renameRequiredInSchema("string")).toBeUndefined();
		expect(renameRequiredInSchema(42)).toBeUndefined();
		expect(renameRequiredInSchema(true)).toBeUndefined();
	});
});

describe("translateRequiredArgs (senpi#9855)", () => {
	const originalSchema = {
		type: "object",
		properties: {
			required: { type: "boolean" },
			name: { type: "string" },
		},
	};

	it("translates the alias back to required when the model used it", () => {
		const args = { mcp_required: true, name: "foo" };
		const result = translateRequiredArgs(args, originalSchema) as Record<string, unknown>;
		expect(result).toHaveProperty("required", true);
		expect(result).not.toHaveProperty("mcp_required");
		expect(result).toHaveProperty("name", "foo");
	});

	it("leaves args unchanged when required is already the key", () => {
		const args = { required: true, name: "foo" };
		const result = translateRequiredArgs(args, originalSchema);
		expect(result).toBe(args);
	});

	it("returns args unchanged when neither required nor alias is present", () => {
		const args = { name: "foo" };
		const result = translateRequiredArgs(args, originalSchema);
		expect(result).toBe(args);
	});

	it("handles nested objects whose schema also has a required property", () => {
		const nestedSchema = {
			type: "object",
			properties: {
				config: {
					type: "object",
					properties: {
						required: { type: "boolean" },
					},
				},
			},
		};
		const args = { config: { mcp_required: true } };
		const result = translateRequiredArgs(args, nestedSchema) as Record<string, unknown>;
		const config = result.config as Record<string, unknown>;
		expect(config).toHaveProperty("required", true);
		expect(config).not.toHaveProperty("mcp_required");
	});

	it("returns args unchanged when neither schema nor args are records", () => {
		expect(translateRequiredArgs("string", originalSchema)).toBe("string");
		expect(translateRequiredArgs({ name: "x" }, true)).toEqual({ name: "x" });
	});
});

describe("kimiSafeSchema (senpi#9855)", () => {
	it("returns the original schema when no property is named required", () => {
		const schema = Type.Object({ value: Type.String() });
		expect(kimiSafeSchema(schema)).toBe(schema);
	});

	it("returns a new TypeBox schema with required renamed when the input has one", () => {
		const schema = Type.Unsafe<unknown>({
			type: "object",
			properties: {
				required: { type: "boolean" },
				name: { type: "string" },
			},
		});
		const result = kimiSafeSchema(schema);
		expect(result).not.toBe(schema);
		const props = Object.keys((result as Record<string, unknown>).properties as Record<string, unknown>);
		expect(props).toContain("mcp_required");
		expect(props).not.toContain("required");
	});

	it("other models see the tool parameter named after the alias, not required", () => {
		// The key invariant: after kimiSafeSchema, the word "required" does not appear
		// as a property key anywhere in the schema's properties tree.
		function hasRequiredProperty(obj: unknown): boolean {
			if (typeof obj !== "object" || obj === null || Array.isArray(obj)) return false;
			const record = obj as Record<string, unknown>;
			if ("properties" in record && typeof record.properties === "object" && record.properties !== null) {
				if ("required" in (record.properties as Record<string, unknown>)) return true;
				for (const child of Object.values(record.properties as Record<string, unknown>)) {
					if (hasRequiredProperty(child)) return true;
				}
			}
			return false;
		}
		const schema = Type.Unsafe<unknown>({
			type: "object",
			properties: {
				required: { type: "boolean" },
				nested: {
					type: "object",
					properties: { required: { type: "string" } },
				},
			},
		});
		const safe = kimiSafeSchema(schema);
		expect(hasRequiredProperty(safe)).toBe(false);
	});
});
