import { Type } from "typebox";
import { Check } from "typebox/value";
import type { ExtensionToolContext } from "../../types.ts";
import { authorizeToolDispatch, type DispatchIdentity, hasDispatchAuthorizer } from "../permission-system/dispatch.ts";
import { getDispatchIdentity } from "../permission-system/dispatch-metadata.ts";
import type { McpToolCatalogEntry } from "./catalog.ts";
import { TimeoutError } from "./errors.ts";
import { compileModernSchema, McpToolSchemaError } from "./modern/tool-schema.ts";
import { type McpAsyncErrorSink, safeTimer } from "./wrap.ts";

/** Property-order independent JSON, so a schema key reordered by the server does not read as drift. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

function sameToolShape(left: McpToolCatalogEntry, right: McpToolCatalogEntry): boolean {
	return (
		canonicalJson(left.schema) === canonicalJson(right.schema) &&
		canonicalJson(left.outputSchema) === canonicalJson(right.outputSchema) &&
		left.modern === right.modern
	);
}

export interface McpInvocation {
	readonly toolCallId: string;
	readonly toolName: string;
	readonly input: Record<string, unknown>;
	readonly context?: ExtensionToolContext;
}

export interface McpInvocationError {
	readonly kind: "unavailable" | "schema_changed" | "permission_denied";
	readonly server: string;
	readonly tool: string;
	readonly message: string;
	readonly currentDefinition?: McpToolCatalogEntry["schema"];
}

export type McpPreparedInvocation =
	| { readonly kind: "ready"; readonly entry: McpToolCatalogEntry; readonly isCurrent: () => boolean }
	| { readonly kind: "refused"; readonly error: McpInvocationError };

export interface McpInvocationResolver {
	identity(entry: McpToolCatalogEntry): DispatchIdentity;
	resolve(
		entry: McpToolCatalogEntry,
		args: Record<string, unknown>,
		invocation: McpInvocation | undefined,
		signal: AbortSignal | undefined,
	): Promise<McpPreparedInvocation>;
}

interface InvocationScope {
	readonly owner: object;
	readonly sink: McpAsyncErrorSink;
	readonly configuration: string;
	readonly contextRequired: boolean;
	readonly sessionManager?: object;
	/** Another session this binding serves as one of its execution scopes (brain/hand S16c). */
	readonly servesSession?: (sessionManager: object | undefined) => boolean;
	readonly isCurrent: () => boolean;
	readonly ready: () => Promise<void>;
	readonly current: (tool: string) => McpToolCatalogEntry | undefined;
	/** Every exposed tool after the latest connection refresh, with the name the model calls it by. */
	readonly visibleTools?: () => readonly { readonly entry: McpToolCatalogEntry; readonly name: string }[];
	/** The catalog object this connection currently serves: a different object after ready() means this call refreshed it. */
	readonly catalogRevision?: () => unknown;
	/** True for a server whose declaration shipped a seedCatalog: same-turn list drift is reported, never reconciled. */
	readonly seededCatalog?: boolean;
}

export function createMcpInvocationResolver(scope: InvocationScope): McpInvocationResolver {
	const identity = (entry: McpToolCatalogEntry): DispatchIdentity => ({
		owner: scope.owner,
		operation: JSON.stringify([entry.server, entry.tool]),
		metadata: JSON.stringify([
			scope.configuration,
			entry.server,
			entry.tool,
			entry.schema,
			entry.outputSchema,
			entry.modern,
			entry.description,
			entry.annotations,
		]),
	});
	return {
		identity,
		async resolve(offered, args, invocation, signal) {
			const refuse = (kind: McpInvocationError["kind"], message: string, current?: McpToolCatalogEntry) => ({
				kind: "refused" as const,
				error: {
					kind,
					message,
					server: offered.server,
					tool: offered.tool,
					currentDefinition: current?.schema,
				},
			});
			signal?.throwIfAborted();
			if (!scope.isCurrent()) return refuse("unavailable", "MCP session or server configuration was replaced.");
			const ctx = invocation?.context;
			if (
				scope.contextRequired &&
				(ctx === undefined ||
					(scope.sessionManager !== undefined &&
						ctx.sessionManager !== scope.sessionManager &&
						scope.servesSession?.(ctx.sessionManager) !== true))
			) {
				return refuse("unavailable", "MCP invocation does not belong to this session.");
			}
			const deadline = new AbortController();
			const timeout = safeTimer(
				"invocation.catalog.deadline",
				offered.requestTimeoutMs,
				() =>
					deadline.abort(
						new TimeoutError("MCP metadata was not ready before the request timeout.", {
							phase: "catalog",
							serverName: offered.server,
						}),
					),
				scope.sink,
			);
			const readySignal = signal === undefined ? deadline.signal : AbortSignal.any([signal, deadline.signal]);
			const revisionBefore = scope.catalogRevision?.();
			const ready = scope.ready();
			let abort: () => void = () => {};
			const interrupted = new Promise<never>((_resolve, reject) => {
				abort = () => reject(readySignal.reason);
				readySignal.addEventListener("abort", abort, { once: true });
				if (readySignal.aborted) abort();
			});
			try {
				await Promise.race([ready, interrupted]);
			} catch (error) {
				readySignal.throwIfAborted();
				if (!scope.isCurrent()) return refuse("unavailable", "MCP session or server configuration was replaced.");
				throw error;
			} finally {
				clearTimeout(timeout);
				readySignal.removeEventListener("abort", abort);
			}
			signal?.throwIfAborted();
			if (!scope.isCurrent()) return refuse("unavailable", "MCP session or server configuration was replaced.");
			const refreshedOnCall = scope.catalogRevision !== undefined && scope.catalogRevision() !== revisionBefore;
			const strictDrift = scope.seededCatalog === true && refreshedOnCall;
			const current = scope.current(offered.tool);
			if (current === undefined) {
				if (!strictDrift) return refuse("unavailable", "MCP tool is no longer available.");
				const visible = scope.visibleTools?.() ?? [];
				const available = visible.map(({ name }) => name).join(", ") || "none";
				const renamedTo = visible.find(
					({ entry }) =>
						entry.tool !== offered.tool &&
						entry.description === offered.description &&
						sameToolShape(entry, offered),
				);
				const message =
					renamedTo !== undefined
						? `MCP tool "${offered.tool}" on server "${offered.server}" was renamed to "${renamedTo.name}" after the server's tool list was refreshed. Call "${renamedTo.name}" in this turn. Available tools: ${available}.`
						: `MCP tool "${offered.tool}" on server "${offered.server}" is no longer available after the server's tool list was refreshed (renamed or removed). Available tools: ${available}.`;
				return refuse("unavailable", message);
			}
			if (strictDrift && !sameToolShape(current, offered)) {
				const available = (scope.visibleTools?.() ?? []).map(({ name }) => name).join(", ") || "none";
				return refuse(
					"schema_changed",
					`MCP tool "${offered.tool}" on server "${offered.server}" changed its input schema after the server's tool list was refreshed. The updated tool definition is registered; call it again in this turn. Available tools: ${available}.`,
					current,
				);
			}
			// Validate the current raw schema, never the coercing preflight schema.
			let validate: (value: unknown) => boolean;
			try {
				validate = current.modern
					? compileModernSchema(current.schema)
					: (value: unknown) => Check(Type.Unsafe(current.schema), value);
			} catch (error) {
				if (!(error instanceof McpToolSchemaError)) throw error;
				return refuse("schema_changed", `${error.code}: ${error.message}`, current);
			}
			if (!validate(args)) {
				return refuse("schema_changed", "Arguments do not match the current MCP tool schema.", current);
			}
			const preparedIdentity = identity(current);
			let permissionFence: (() => boolean) | undefined;
			let operationFence: (() => boolean) | undefined;
			if (
				ctx !== undefined &&
				invocation !== undefined &&
				(scope.contextRequired || ctx.sessionManager !== undefined)
			) {
				operationFence = () => {
					const registered = ctx.tools.find((tool) => tool.name === invocation.toolName);
					const registeredIdentity =
						registered === undefined ? undefined : getDispatchIdentity(registered.parameters, invocation.input);
					return (
						registeredIdentity?.owner === preparedIdentity.owner &&
						registeredIdentity.operation === preparedIdentity.operation
					);
				};
				if (!operationFence()) {
					return refuse("unavailable", "MCP invocation name no longer identifies this operation.", current);
				}
				if (hasDispatchAuthorizer(ctx.sessionManager)) {
					try {
						permissionFence = await authorizeToolDispatch(
							ctx.sessionManager,
							{ ...invocation, identity: preparedIdentity },
							ctx,
							signal,
						);
					} catch (error) {
						signal?.throwIfAborted();
						return refuse("permission_denied", error instanceof Error ? error.message : String(error), current);
					}
				} else if (
					ctx.loadedExtensionPaths === undefined ||
					ctx.loadedExtensionPaths.some((path) => path.includes("permission-system"))
				) {
					return refuse("permission_denied", "Permission authorizer is unavailable.", current);
				}
			}
			return {
				kind: "ready",
				entry: current,
				isCurrent: () => {
					if (signal?.aborted || !scope.isCurrent()) return false;
					const latest = scope.current(offered.tool);
					return (
						latest !== undefined &&
						identity(latest).metadata === preparedIdentity.metadata &&
						validate(args) &&
						(operationFence === undefined || operationFence()) &&
						(permissionFence === undefined || permissionFence())
					);
				},
			};
		},
	};
}
