import { createHash } from "node:crypto";
import { getConfigValueEnvVarNames } from "../../../resolve-config-value.ts";
import type { McpServerDeclaration } from "./config-schema.ts";
import type { ServerConnectionOptions } from "./connection-types.ts";

type SharingScope = "host" | "directory" | "session";
const sessionDependent = new WeakMap<object, SharingScope>();
const cwdVariable = /(?:cwd|^PWD$|^OLDPWD$)/i;
const cwdTemplate = /\$\{[^}]*(?:cwd|PWD)[^}]*\}/i;
const sessionTemplate = /\$\{[^}]*session[^}]*\}/i;

/** Preserve interpolation provenance without changing serialized config/cache identity. */
export function inheritMcpSharingScope(source: McpServerDeclaration, target: McpServerDeclaration): void {
	const scope = mcpSharingScope(source);
	if (scope !== "host") sessionDependent.set(target, scope);
}

/** A session input wins even when another input names a common directory. */
export function mcpSharingScope(config: McpServerDeclaration, cwd?: string): SharingScope {
	if (config.type === "http") return "host";
	const inherited = sessionDependent.get(config);
	const values = [config.command, ...(config.args ?? []), ...Object.values(config.env ?? {})];
	const inputs = [...values, config.cwd, ...Object.values(config.headers ?? {}), config.oauth?.clientSecret];
	// Structured references lose their variable names when a connection generation resolves them.
	const keys = Object.keys(config.env ?? {});
	for (const input of inputs) {
		if (typeof input === "object") keys.push(...getConfigValueEnvVarNames(input));
	}
	if (
		inherited === "session" ||
		keys.some((key) => /session/i.test(key)) ||
		inputs.some((value) => typeof value === "string" && sessionTemplate.test(value))
	)
		return "session";
	if (
		inherited === "directory" ||
		keys.some((key) => cwdVariable.test(key)) ||
		inputs.some((value) => typeof value === "string" && cwdTemplate.test(value)) ||
		(cwd !== undefined && values.some((value) => typeof value === "string" && value.includes(cwd)))
	)
		return "directory";
	return "host";
}

export function shareable(config: McpServerDeclaration, cwd?: string): boolean {
	return mcpSharingScope(config, cwd) === "host";
}

/** Transport identity excludes per-owner exposure and idle/keep-alive policy. */
export function sharedMcpKey(
	options: ServerConnectionOptions & { readonly workerCwd?: string },
	agentDir: string,
): string {
	const { config, env } = options;
	const bearer = config.bearerTokenEnv;
	const identity = {
		...(options.projectPolicy === undefined
			? {}
			: {
					declarationDigest: options.projectPolicy.identity,
					policyDigest: options.projectPolicy.policyDigest,
					skillAuthorityDigest: options.projectPolicy.provenanceDigest,
				}),
		credentialIdentity: options.credentialIdentity,
		workerCwd: options.workerCwd,
		agentDir,
		name: options.serverName,
		type: config.type,
		protocol: config.protocol ?? "auto",
		url: config.type === "http" ? config.url : undefined,
		command: config.type === "stdio" ? config.command : undefined,
		args: config.type === "stdio" ? config.args : undefined,
		cwd: config.type === "stdio" ? (config.cwd ?? process.cwd()) : undefined,
		env: config.type === "stdio" ? { ...env, ...config.env } : undefined,
		headers: config.headers,
		auth: config.auth,
		oauth: config.oauth,
		bearer: bearer === undefined ? undefined : (env?.[bearer] ?? process.env[bearer]),
		connectTimeoutMs: config.connectTimeoutMs,
		logLevel: config.logLevel,
	};
	return createHash("sha256").update(stableJson(identity)).digest("hex");
}

function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
	if (value !== null && typeof value === "object") {
		return `{${Object.entries(value)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}
