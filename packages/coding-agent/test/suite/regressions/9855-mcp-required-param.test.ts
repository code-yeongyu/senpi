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

// Issue 3: `required` list inside allOf / anyOf / oneOf branches must be updated (senpi#9855).
describe("renameRequiredInSchema - required array in combiner branches (senpi#9855)", () => {
	it("updates required array inside allOf branch when property was renamed", () => {
		const schema = {
			type: "object",
			properties: { required: { type: "string" }, name: { type: "string" } },
			allOf: [{ required: ["required", "name"] }],
		};
		const result = renameRequiredInSchema(schema);
		if (result === undefined) throw new Error("expected a renamed schema");
		const branch = (result.allOf as unknown[])[0] as Record<string, unknown>;
		expect(branch.required).toEqual(["mcp_required", "name"]);
	});

	it("updates required array inside anyOf branch when property was renamed", () => {
		const schema = {
			type: "object",
			properties: { required: { type: "string" } },
			anyOf: [{ required: ["required"] }, { type: "null" }],
		};
		const result = renameRequiredInSchema(schema);
		if (result === undefined) throw new Error("expected a renamed schema");
		const branch = (result.anyOf as unknown[])[0] as Record<string, unknown>;
		expect(branch.required).toEqual(["mcp_required"]);
	});

	it("updates required array inside oneOf branch when property was renamed", () => {
		const schema = {
			type: "object",
			properties: { required: { type: "string" } },
			oneOf: [{ required: ["required"] }, { required: [] }],
		};
		const result = renameRequiredInSchema(schema);
		if (result === undefined) throw new Error("expected a renamed schema");
		const branch = (result.oneOf as unknown[])[0] as Record<string, unknown>;
		expect(branch.required).toEqual(["mcp_required"]);
	});

	it("leaves branch required arrays unchanged when branch has no matching rename", () => {
		const schema = {
			type: "object",
			properties: { required: { type: "string" } },
			allOf: [{ required: ["name"] }],
		};
		const result = renameRequiredInSchema(schema);
		if (result === undefined) throw new Error("expected a renamed schema");
		const branch = (result.allOf as unknown[])[0] as Record<string, unknown>;
		expect(branch.required).toEqual(["name"]);
	});
});

// Issue 1: translateRequiredArgs must cover items, additionalProperties, and combiners (senpi#9855).
describe("translateRequiredArgs - items, additionalProperties, allOf/anyOf/oneOf (senpi#9855)", () => {
	it("translates alias inside an array element (items)", () => {
		const schema = {
			type: "object",
			properties: {
				items: {
					type: "array",
					items: {
						type: "object",
						properties: { required: { type: "boolean" } },
					},
				},
			},
		};
		const args = { items: [{ mcp_required: true }, { mcp_required: false }] };
		const result = translateRequiredArgs(args, schema) as Record<string, unknown>;
		const translated = result.items as Array<Record<string, unknown>>;
		expect(translated[0]).toEqual({ required: true });
		expect(translated[1]).toEqual({ required: false });
	});

	it("round-trips rename/translate for items schema", () => {
		const schema = {
			type: "object",
			properties: {
				entries: {
					type: "array",
					items: {
						type: "object",
						properties: { required: { type: "boolean" }, label: { type: "string" } },
					},
				},
			},
		};
		const renamed = renameRequiredInSchema(schema);
		if (renamed === undefined) throw new Error("expected a renamed schema");
		// Verify rename
		const itemsProps = (
			((renamed.properties as Record<string, unknown>).entries as Record<string, unknown>).items as Record<
				string,
				unknown
			>
		).properties as Record<string, unknown>;
		expect(itemsProps).toHaveProperty("mcp_required");
		expect(itemsProps).not.toHaveProperty("required");
		// Verify translate-back
		const args = { entries: [{ mcp_required: true, label: "x" }] };
		const result = translateRequiredArgs(args, schema) as Record<string, unknown>;
		const translatedItem = (result.entries as Array<Record<string, unknown>>)[0];
		expect(translatedItem).toEqual({ required: true, label: "x" });
	});

	it("translates alias in additionalProperties values", () => {
		const schema = {
			type: "object",
			properties: {},
			additionalProperties: {
				type: "object",
				properties: { required: { type: "boolean" } },
			},
		};
		const args = { extra: { mcp_required: true } };
		const result = translateRequiredArgs(args, schema) as Record<string, unknown>;
		expect(result.extra).toEqual({ required: true });
	});

	it("round-trips rename/translate for additionalProperties schema", () => {
		const schema = {
			type: "object",
			properties: {},
			additionalProperties: {
				type: "object",
				properties: { required: { type: "string" }, value: { type: "number" } },
			},
		};
		const renamed = renameRequiredInSchema(schema);
		if (renamed === undefined) throw new Error("expected a renamed schema");
		const addlProps = (renamed.additionalProperties as Record<string, unknown>).properties as Record<string, unknown>;
		expect(addlProps).toHaveProperty("mcp_required");
		expect(addlProps).not.toHaveProperty("required");
		const args = { myKey: { mcp_required: "yes", value: 42 } };
		const result = translateRequiredArgs(args, schema) as Record<string, unknown>;
		expect(result.myKey).toEqual({ required: "yes", value: 42 });
	});

	it("translates alias via allOf branch rename", () => {
		const schema = {
			type: "object",
			allOf: [
				{
					type: "object",
					properties: { required: { type: "boolean" } },
				},
			],
		};
		const args = { mcp_required: true };
		const result = translateRequiredArgs(args, schema) as Record<string, unknown>;
		expect(result).toHaveProperty("required", true);
		expect(result).not.toHaveProperty("mcp_required");
	});

	it("round-trips rename/translate for allOf branch rename", () => {
		const schema = {
			type: "object",
			allOf: [
				{
					type: "object",
					properties: { required: { type: "boolean" }, name: { type: "string" } },
				},
			],
		};
		const renamed = renameRequiredInSchema(schema);
		if (renamed === undefined) throw new Error("expected a renamed schema");
		const branchProps = ((renamed.allOf as unknown[])[0] as Record<string, unknown>).properties as Record<
			string,
			unknown
		>;
		expect(branchProps).toHaveProperty("mcp_required");
		expect(branchProps).not.toHaveProperty("required");
		const args = { mcp_required: true, name: "foo" };
		const result = translateRequiredArgs(args, schema) as Record<string, unknown>;
		expect(result).toEqual({ required: true, name: "foo" });
	});

	it("round-trips rename/translate for anyOf branch rename", () => {
		const schema = {
			type: "object",
			anyOf: [
				{ type: "object", properties: { required: { type: "string" } } },
				{ type: "object", properties: { value: { type: "number" } } },
			],
		};
		const renamed = renameRequiredInSchema(schema);
		if (renamed === undefined) throw new Error("expected a renamed schema");
		const branchProps = ((renamed.anyOf as unknown[])[0] as Record<string, unknown>).properties as Record<
			string,
			unknown
		>;
		expect(branchProps).toHaveProperty("mcp_required");
		const args = { mcp_required: "val" };
		const result = translateRequiredArgs(args, schema) as Record<string, unknown>;
		expect(result).toEqual({ required: "val" });
	});

	it("round-trips rename/translate for oneOf branch rename", () => {
		const schema = {
			type: "object",
			oneOf: [
				{ type: "object", properties: { required: { type: "boolean" } } },
				{ type: "object", properties: { flag: { type: "boolean" } } },
			],
		};
		const renamed = renameRequiredInSchema(schema);
		if (renamed === undefined) throw new Error("expected a renamed schema");
		const branchProps = ((renamed.oneOf as unknown[])[0] as Record<string, unknown>).properties as Record<
			string,
			unknown
		>;
		expect(branchProps).toHaveProperty("mcp_required");
		const args = { mcp_required: true };
		const result = translateRequiredArgs(args, schema) as Record<string, unknown>;
		expect(result).toEqual({ required: true });
	});
});

// Issue 2: schema rename must only apply when isKimiK3 option is set (senpi#9855).
import type { ServerConnection } from "../../../src/core/extensions/builtin/mcp/connection.ts";
import type { McpToolCatalogEntry } from "../../../src/core/extensions/builtin/mcp/catalog.ts";
import { createMcpToolDefinition } from "../../../src/core/extensions/builtin/mcp/expose/register.ts";

/** Build a minimal fake catalog entry for unit tests that do not invoke the tool. */
function fakeCatalogEntry(inputSchema: Record<string, unknown>): McpToolCatalogEntry {
	return {
		server: "test-server",
		tool: "test-tool",
		schema: inputSchema as McpToolCatalogEntry["schema"],
		requestTimeoutMs: 5000,
		connection: {
			reportSkippedTool: () => {},
		} as unknown as ServerConnection,
	};
}

describe("createMcpToolDefinition - Kimi K3 gating (senpi#9855)", () => {
	it("does not rename required parameter for non-Kimi models (no isKimiK3 option)", () => {
		const entry = fakeCatalogEntry({
			type: "object",
			properties: {
				required: { type: "boolean", description: "Whether this is required" },
				name: { type: "string" },
			},
		});
		const tool = createMcpToolDefinition(entry, "test-tool");
		const props = (tool.parameters as Record<string, unknown>).properties as Record<string, unknown>;
		expect(props).toHaveProperty("required");
		expect(props).not.toHaveProperty("mcp_required");
		// No prepareArguments hook needed for non-Kimi models.
		expect(tool.prepareArguments).toBeUndefined();
	});

	it("renames required parameter when isKimiK3 option is true", () => {
		const entry = fakeCatalogEntry({
			type: "object",
			properties: {
				required: { type: "boolean", description: "Whether this is required" },
				name: { type: "string" },
			},
		});
		const tool = createMcpToolDefinition(entry, "test-tool", { isKimiK3: true });
		const props = (tool.parameters as Record<string, unknown>).properties as Record<string, unknown>;
		expect(props).not.toHaveProperty("required");
		expect(props).toHaveProperty("mcp_required");
		// prepareArguments must be set to translate back before the MCP server call.
		expect(typeof tool.prepareArguments).toBe("function");
	});

	it("prepareArguments translates mcp_required back to required before the server call", () => {
		const entry = fakeCatalogEntry({
			type: "object",
			properties: {
				required: { type: "boolean" },
				name: { type: "string" },
			},
		});
		const tool = createMcpToolDefinition(entry, "test-tool", { isKimiK3: true });
		if (tool.prepareArguments === undefined) throw new Error("expected prepareArguments to be set");
		const translated = tool.prepareArguments({ mcp_required: true, name: "x" }) as Record<string, unknown>;
		expect(translated).toHaveProperty("required", true);
		expect(translated).not.toHaveProperty("mcp_required");
		expect(translated).toHaveProperty("name", "x");
	});
});
