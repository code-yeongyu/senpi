import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { structuralSchemaKey } from "@earendil-works/pi-ai";

const repoRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
const validationPath = fileURLToPath(new URL("../../../../ai/src/utils/validation.ts", import.meta.url));
const evalSchemaPath = fileURLToPath(new URL("../../../../senpi-codemode/src/tool/types.ts", import.meta.url));
const mcpSchemaCompatPath = fileURLToPath(
	new URL("../../../src/core/extensions/builtin/mcp/expose/schema-compat.ts", import.meta.url),
);
const loaderPath = fileURLToPath(new URL("../../../src/core/resource-loader.ts", import.meta.url));
const cachePath = fileURLToPath(new URL("../../../src/core/extensions/extension-module-cache.ts", import.meta.url));
const tsconfigPath = fileURLToPath(new URL("../../../../../tsconfig.json", import.meta.url));
const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(prefix: string): string {
	const root = mkdtempSync(join(tmpdir(), prefix));
	roots.push(root);
	return root;
}

function runBunEval(source: string, env: Record<string, string> = {}): string {
	return execFileSync("bun", ["--tsconfig-override", tsconfigPath, "--eval", source], {
		cwd: repoRoot,
		encoding: "utf8",
		timeout: 60_000,
		env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", ...env },
	}).trim();
}

function lastJsonLine(output: string): Record<string, unknown> {
	const line = output.split("\n").at(-1);
	if (line === undefined) throw new Error("child produced no output");
	return JSON.parse(line) as Record<string, unknown>;
}

function validateSessions(sessions: number): {
	keysDefined: boolean;
	keysEqual: boolean;
	validators: number;
	evalCodeStrings: number;
} {
	const output = runBunEval(`
import { convertJsonSchemaToTypeBox } from ${JSON.stringify(mcpSchemaCompatPath)};
import { createEvalInputSchema } from ${JSON.stringify(evalSchemaPath)};
import { structuralSchemaKey, validateToolArguments } from ${JSON.stringify(validationPath)};

const evalSchemas = [];
const evalClones = [];
const mcpSchemas = [];
const mcpSchema = { type: "object", properties: { value: { type: "string" } }, required: ["value"] };
for (let index = 0; index < ${sessions}; index++) {
	const schema = createEvalInputSchema({ js: true, py: true, rb: true, jl: true });
	const generic = Object.create(Object.getPrototypeOf(schema), Object.getOwnPropertyDescriptors(schema));
	evalSchemas.push(schema);
	evalClones.push(generic);
	const evalTool = { name: "eval", description: "", parameters: generic };
	const evalCall = {
		id: "eval-" + index,
		type: "toolCall",
		name: "eval",
		arguments: { language: "js", code: "print(1)", summary: "session " + index },
	};
	const validated = validateToolArguments(evalTool, evalCall);
	if (validated.code !== "print(1)") throw new Error("valid eval arguments were rejected");
	let rejected = false;
	try {
		validateToolArguments(evalTool, { ...evalCall, arguments: { language: "js", code: 123 } });
	} catch {
		rejected = true;
	}
	if (!rejected) throw new Error("invalid eval arguments were accepted");
	const mcpParameters = convertJsonSchemaToTypeBox(mcpSchema, false).schema;
	mcpSchemas.push(mcpParameters);
	const validatedMcp = validateToolArguments(
		{ name: "mcp_fx_tool", description: "", parameters: mcpParameters },
		{ id: "mcp-" + index, type: "toolCall", name: "mcp_fx_tool", arguments: { value: "ok" } },
	);
	if (validatedMcp.value !== "ok") throw new Error("valid mcp arguments were rejected");
}
const evalKeys = evalSchemas.map((schema) => structuralSchemaKey(schema));
const mcpKeys = mcpSchemas.map((schema) => structuralSchemaKey(schema));
const snapshot = JSON.parse(Bun.generateHeapSnapshot("v8"));
const fields = snapshot.snapshot.meta.node_fields;
const fieldCount = fields.length;
const nodeTypes = snapshot.snapshot.meta.node_types[0];
const typeAt = fields.indexOf("type");
const nameAt = fields.indexOf("name");
let validators = 0;
let evalCodeStrings = 0;
for (let index = 0; index < snapshot.snapshot.node_count; index++) {
	const base = index * fieldCount;
	const type = nodeTypes[snapshot.nodes[base + typeAt]];
	const name = snapshot.strings[snapshot.nodes[base + nameAt]] ?? "";
	if (type === "object" && name === "Validator") validators++;
	if (type === "concatenated string" && name.includes("const check_0") && name.includes("language")) evalCodeStrings++;
}
console.log(JSON.stringify({
	keysDefined:
		evalKeys.every((key) => key !== undefined) && mcpKeys.every((key) => key !== undefined),
	keysEqual:
		evalKeys.every((key) => key === evalKeys[0]) && mcpKeys.every((key) => key === mcpKeys[0]),
	validators,
	evalCodeStrings,
}));
`);
	const parsed = lastJsonLine(output);
	return {
		keysDefined: parsed.keysDefined === true,
		keysEqual: parsed.keysEqual === true,
		validators: Number(parsed.validators),
		evalCodeStrings: Number(parsed.evalCodeStrings),
	};
}

describe("senpi#4999 residual module and validator cache reuse", () => {
	it("accepts TypeBox Unsafe metadata in the structural cache key while rejecting unsafe custom markers", () => {
		const first = Type.Unsafe({ type: "object", properties: { value: { type: "string" } }, required: ["value"] });
		const second = Type.Unsafe({
			required: ["value"],
			properties: { value: { type: "string" } },
			type: "object",
		});
		expect(structuralSchemaKey(first)).toBeDefined();
		expect(structuralSchemaKey(first)).toBe(structuralSchemaKey(second));

		const nested = Type.Object({ format: Type.Unsafe({ type: "string", enum: ["markdown", "text"] }) });
		expect(structuralSchemaKey(nested)).toBeDefined();

		const refined = Type.Object({ value: Type.Refine(Type.String(), (value) => value === "ok") });
		expect(structuralSchemaKey(refined)).toBeUndefined();

		const customMarker: Record<string, unknown> = { type: "string" };
		Object.defineProperty(customMarker, "~unsafe", { value: { arbitrary: true }, enumerable: false });
		expect(structuralSchemaKey(customMarker)).toBeUndefined();
	});

	it("shares compiled eval and legacy MCP validators across sessions", () => {
		const one = validateSessions(1);
		const three = validateSessions(3);
		expect(one.keysDefined).toBe(true);
		expect(three.keysDefined).toBe(true);
		expect(three.keysEqual).toBe(true);
		expect(three.validators).toBe(one.validators);
		expect(three.evalCodeStrings).toBe(one.evalCodeStrings);
	});

	it("reuses one extension module generation for unchanged session loads and still hot-reloads edited sources", () => {
		const root = tempRoot("senpi-4999-module-cache-");
		const entry = join(root, "extension.ts");
		const agentDir = join(root, "agent");
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(entry, 'export default pi => pi.registerCommand("probe", { handler: async () => "before" });\n');
		const output = runBunEval(
			`
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DefaultResourceLoader } from ${JSON.stringify(loaderPath)};
import { extensionModuleGenerationCount } from ${JSON.stringify(cachePath)};

const root = ${JSON.stringify(root)};
const entry = ${JSON.stringify(entry)};
const agentDir = join(root, "agent");
mkdirSync(agentDir, { recursive: true });
const source = (value) =>
	"export default pi => pi.registerCommand(\\"probe\\", { handler: async () => " + JSON.stringify(value) + " });\\n";
const load = async () => {
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		additionalExtensionPaths: [entry],
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await loader.reload();
	const result = loader.getExtensions();
	if (result.errors.length > 0) throw new Error(JSON.stringify(result.errors));
	const probe = result.extensions
		.flatMap((extension) => [...extension.commands.values()])
		.find((command) => command.name === "probe");
	if (probe === undefined) throw new Error("probe command missing");
	return { generation: extensionModuleGenerationCount(), value: await probe.handler("", {}) };
};
const first = await load();
const second = await load();
writeFileSync(entry, source("after"));
const third = await load();
const fourth = await load();
console.log(JSON.stringify({ first, second, third, fourth }));
`,
			{
				HOME: root,
				TMPDIR: root,
				SENPI_CODING_AGENT_DIR: agentDir,
				SENPI_CODING_AGENT_SESSION_DIR: join(root, "sessions"),
				PI_OFFLINE: "1",
				PI_TELEMETRY: "0",
			},
		);
		const parsed = lastJsonLine(output) as {
			first: { generation: number; value: string };
			second: { generation: number; value: string };
			third: { generation: number; value: string };
			fourth: { generation: number; value: string };
		};
		expect(parsed.second.generation).toBe(parsed.first.generation);
		expect(parsed.second.value).toBe("before");
		expect(parsed.third.generation).toBe(parsed.first.generation + 1);
		expect(parsed.third.value).toBe("after");
		expect(parsed.fourth.generation).toBe(parsed.third.generation);
		expect(parsed.fourth.value).toBe("after");
	});
});
