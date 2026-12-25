/**
 * `list_remembered_permissions` / `remove_remembered_permission` (senpi#8870): the "Always allow" rules a project's
 * person has given, for a settings screen. Both name the project's folder and need no open session. The permission
 * system owns the file; every open session of the project follows a removal on its next decision.
 */
import { isAbsolute } from "node:path";
import {
	listRememberedPermissions,
	type RememberedPermission,
	removeRememberedPermissions,
} from "../../core/extensions/builtin/permission-system/storage.ts";
import { RPC_ERROR_INVALID_ARGUMENT } from "./rpc-error-types.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";

type Command = Extract<RpcCommand, { type: "list_remembered_permissions" | "remove_remembered_permission" }>;

const RPC_ERROR_REMEMBERED_PERMISSIONS_UNAVAILABLE = "remembered_permissions_unavailable";

function refusal(command: Command, errorCode: string, error: string): RpcResponse {
	return { id: command.id, type: "response", command: command.type, success: false, error, errorCode };
}

function named(
	command: Extract<Command, { type: "remove_remembered_permission" }>,
): RememberedPermission | "all" | undefined {
	const { all, permission, pattern } = command;
	if (all === true) return permission === undefined && pattern === undefined ? "all" : undefined;
	if (all !== undefined || typeof permission !== "string" || typeof pattern !== "string") return undefined;
	return { permission, pattern };
}

export function answerRememberedPermissions(agentDir: string | undefined, command: Command): RpcResponse {
	const { id, cwd } = command;
	if (typeof cwd !== "string" || !isAbsolute(cwd))
		return refusal(command, RPC_ERROR_INVALID_ARGUMENT, `${command.type} needs cwd, the project's absolute folder.`);
	if (agentDir === undefined)
		return refusal(command, RPC_ERROR_REMEMBERED_PERMISSIONS_UNAVAILABLE, "This host keeps no agent directory.");
	try {
		if (command.type === "list_remembered_permissions")
			return {
				id,
				type: "response",
				command: command.type,
				success: true,
				data: { rules: listRememberedPermissions(agentDir, cwd) },
			};
		const rule = named(command);
		if (rule === undefined)
			return refusal(command, RPC_ERROR_INVALID_ARGUMENT, "Name either permission and pattern, or all: true.");
		return {
			id,
			type: "response",
			command: command.type,
			success: true,
			data: { removed: removeRememberedPermissions(agentDir, cwd, rule) },
		};
	} catch (cause) {
		return refusal(
			command,
			RPC_ERROR_REMEMBERED_PERMISSIONS_UNAVAILABLE,
			cause instanceof Error ? cause.message : String(cause),
		);
	}
}
