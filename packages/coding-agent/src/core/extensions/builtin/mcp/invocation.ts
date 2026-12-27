import { Type } from "typebox";
import { Check } from "typebox/value";
import type { ExtensionToolContext } from "../../types.ts";
import { authorizeToolDispatch, type DispatchIdentity, hasDispatchAuthorizer } from "../permission-system/dispatch.ts";
import { getDispatchIdentity } from "../permission-system/dispatch-metadata.ts";
import type { McpToolCatalogEntry } from "./catalog.ts";
import { TimeoutError } from "./errors.ts";
import { compileModernSchema, McpToolSchemaError } from "./modern/tool-schema.ts";
import { type McpAsyncErrorSink, safeTimer } from "./wrap.ts";

/** Property-order independent JSON; an undefined-valued key is absent, as JSON serialization would make it. */
function canonicalJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>;
		return `{${Object.keys(record)
			.filter((key) => record[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

/** Only the schema shape counts as drift: whether the transport negotiated the modern revision does not. */
function sameToolShape(left: McpToolCatalogEntry, right: McpToolCatalogEntry): boolean {
	return (
		canonicalJson(left.schema) === canonicalJson(right.schema) &&
		canonicalJson(left.outputSchema) === canonicalJson(right.outputSchema)
	);
}

interface VisibleMcpTool {
	readonly entry: McpToolCatalogEntry;
	readonly name: string;
	readonly callableNow: boolean;
	/** Set in proxy exposure: the always-active gateway tool that calls this server-side tool. */
	readonly gatewayTool?: string;
}

/** Names the model can call now, marking any that are inactive (search mode needs tool_search first). */
function availableToolsText(visible: readonly VisibleMcpTool[]): string {
	if (visible.length === 0) return "none";
	if (visible.every((tool) => tool.callableNow)) return visible.map((tool) => tool.name).join(", ");
	return visible
		.map((tool) =>
			tool.callableNow ? `${tool.name} (callable now)` : `${tool.name} (inactive; search first with tool_search)`,
		)
		.join(", ");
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
	/** Every exposed tool after the latest connection refresh, with the name the model calls it by and whether it is active now. */
	readonly visibleTools?: () => readonly VisibleMcpTool[];
	/** Activate registered tools by name in this session before returning a drift refusal. */
	readonly activateTools?: (names: readonly string[]) => void;
	/** True for a server whose declaration shipped a seedCatalog: same-turn list drift is reported, never reconciled. */
	readonly seededCatalog?: boolean;
	/** False when the server is connected but this connection's tools/list has not been read: nothing is known of its tools. */
	readonly listRead?: () => boolean;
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
			// Drift is decided by the list the OFFER came from: a shipped seed or saved cache never confirmed
			// by a live connection is strict, whoever refreshed the connection in between (a sibling call in
			// this message, another session sharing it). An offer built from a live refresh reconciles as before.
			const strictDrift = scope.seededCatalog === true && offered.catalogUnconfirmed === true;
			const current = scope.current(offered.tool);
			if (current === undefined) {
				if (!strictDrift) return refuse("unavailable", "MCP tool is no longer available.");
				if (scope.listRead?.() === false)
					return refuse(
						"unavailable",
						`The tool list of MCP server "${offered.server}" could not be read, so "${offered.tool}" was not called. Try again.`,
					);
				const visible = scope.visibleTools?.() ?? [];
				const renamedTo = visible.find(
					({ entry }) =>
						entry.tool !== offered.tool &&
						entry.description === offered.description &&
						sameToolShape(entry, offered),
				);
				if (renamedTo !== undefined) {
					if (!renamedTo.callableNow) scope.activateTools?.([renamedTo.name]);
					const after = scope.visibleTools?.() ?? visible;
					const renamedAfter = after.find((tool) => tool.name === renamedTo.name) ?? renamedTo;
					const available = availableToolsText(after);
					const label = after.some((tool) => tool.gatewayTool !== undefined)
						? "Available server tools"
						: "Available tools";
					const howToCall =
						renamedAfter.gatewayTool !== undefined
							? `Call it through the "${renamedAfter.gatewayTool}" gateway tool with op:"call" in this turn.`
							: renamedAfter.callableNow
								? `Call "${renamedAfter.name}" in this turn.`
								: `It is not active yet; search first with tool_search, then call "${renamedAfter.name}" in this turn.`;
					const message = `MCP tool "${offered.tool}" on server "${offered.server}" was renamed to "${renamedAfter.name}" after the server's tool list was refreshed. ${howToCall} ${label}: ${available}.`;
					return refuse("unavailable", message);
				}
				const label = visible.some((tool) => tool.gatewayTool !== undefined)
					? "Available server tools"
					: "Available tools";
				return refuse(
					"unavailable",
					`MCP tool "${offered.tool}" on server "${offered.server}" is no longer available after the server's tool list was refreshed (renamed or removed). ${label}: ${availableToolsText(visible)}.`,
				);
			}
			if (strictDrift && !sameToolShape(current, offered)) {
				let visible = scope.visibleTools?.() ?? [];
				const currentVisible = visible.find(({ entry }) => entry.tool === current.tool);
				if (currentVisible !== undefined && !currentVisible.callableNow) {
					scope.activateTools?.([currentVisible.name]);
					visible = scope.visibleTools?.() ?? visible;
				}
				const updatedVisible = visible.find(({ entry }) => entry.tool === current.tool) ?? currentVisible;
				const available = availableToolsText(visible);
				const label = visible.some((tool) => tool.gatewayTool !== undefined)
					? "Available server tools"
					: "Available tools";
				const howToCall =
					updatedVisible?.gatewayTool !== undefined
						? `call it again through the "${updatedVisible.gatewayTool}" gateway tool with op:"call" in this turn.`
						: updatedVisible === undefined || updatedVisible.callableNow
							? "call it again in this turn."
							: "it is inactive; search first with tool_search, then call it again in this turn.";
				const message = `MCP tool "${offered.tool}" on server "${offered.server}" changed its input schema after the server's tool list was refreshed. The updated tool definition is registered; ${howToCall} ${label}: ${available}.`;
				return refuse("schema_changed", message, current);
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
