/**
 * `list_remembered_permissions` / `remove_remembered_permission` (senpi#8870): the "Always allow" rules a project's
 * person has given, for a settings screen. Both name the project's folder and need no open session; every open session
 * of the project re-reads the store on its next decision, so a removed rule asks again there.
 */
import { access, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { automountTriggerPath } from "@code-yeongyu/senpi-machine-ops";
import {
	approvedStoreLock,
	approvedStorePathOf,
	approvedStoreText,
	getLegacyPermissionsPath,
	migratedMarkerPath,
	parseApprovedRules,
} from "../../core/extensions/builtin/permission-system/storage.ts";
import { type HeldFileLock, lockWithLossHandling } from "../../core/file-lock.ts";
import type { Rule } from "../../core/extensions/builtin/permission-system/types.ts";
import { readStored, replaceAtomically, serializeWrite } from "./project-file-store.ts";
import { RPC_ERROR_INVALID_ARGUMENT } from "./rpc-error-types.ts";
import type { RpcCommand, RpcResponse } from "./rpc-types.ts";

type Command = Extract<RpcCommand, { type: "list_remembered_permissions" | "remove_remembered_permission" }>;

export interface RememberedPermission {
	readonly permission: string;
	readonly pattern: string;
}

const RPC_ERROR_REMEMBERED_PERMISSIONS_UNAVAILABLE = "remembered_permissions_unavailable";
/** About three seconds; a change of the store takes milliseconds. */
const LOCK_RETRIES = { retries: 30, factor: 1, minTimeout: 100, maxTimeout: 100 };

async function storeOf(agentDir: string, projectDir: string): Promise<string> {
	// The same key `approvedStorePath` finds: the real path, or the spelling when that cannot be asked.
	const unmounted = (await automountTriggerPath(projectDir)) !== undefined;
	const folder = unmounted ? resolve(projectDir) : await realpath(projectDir).catch(() => resolve(projectDir));
	return approvedStorePathOf(agentDir, folder);
}

async function textOf(path: string): Promise<string | undefined> {
	const stored = await readStored(path);
	if (stored.kind === "missing") return undefined;
	if (stored.kind === "file") return stored.bytes.toString("utf8");
	throw new Error("The remembered permissions file is a link, not a file, or too large; it was not read or changed.");
}

async function exists(path: string): Promise<boolean> {
	return access(path).then(
		() => true,
		() => false,
	);
}

/** The rules the next session would load, each once. Before its first load a project's rules are in the legacy file. */
async function rulesOf(store: string, projectDir: string): Promise<Rule[]> {
	let rules: Rule[];
	const text = await textOf(store);
	if (text !== undefined) rules = parseApprovedRules(text);
	else if (await exists(migratedMarkerPath(store))) rules = [];
	else rules = parseApprovedRules((await textOf(getLegacyPermissionsPath(projectDir))) ?? "", false);
	return [...new Map(rules.map((rule) => [JSON.stringify([rule.permission, rule.pattern]), rule])).values()];
}

/** Throws when the store cannot be read: a person must not be shown "none" for rules that still hold. */
export async function listRememberedPermissions(agentDir: string, projectDir: string): Promise<RememberedPermission[]> {
	const rules = await rulesOf(await storeOf(agentDir, projectDir), projectDir);
	return rules.map(({ permission, pattern }) => ({ permission, pattern }));
}

/**
 * Removes one rule, or all, and returns how many went. The store is read, filtered and replaced under the lock every
 * writer takes, so neither another host's removal nor an answer given meanwhile is undone.
 */
export async function removeRememberedPermissions(
	agentDir: string,
	projectDir: string,
	remove: RememberedPermission | "all",
): Promise<number> {
	const store = await storeOf(agentDir, projectDir);
	return serializeWrite(store, async () => {
		if ((await rulesOf(store, projectDir)).length === 0) return 0;
		await mkdir(dirname(store), { recursive: true });
		const lock = await lockWithLossHandling(store, { ...approvedStoreLock(store), retries: LOCK_RETRIES });
		try {
			return await removeLocked(lock, store, projectDir, remove);
		} finally {
			await lock.release();
		}
	});
}

async function removeLocked(
	lock: HeldFileLock,
	store: string,
	projectDir: string,
	remove: RememberedPermission | "all",
): Promise<number> {
	const rules = await rulesOf(store, projectDir);
	const kept =
		remove === "all"
			? []
			: rules.filter((rule) => rule.permission !== remove.permission || rule.pattern !== remove.pattern);
	if (kept.length === rules.length) return 0;
	// Writing the store also settles the legacy file: it is never imported once the store exists.
	const target = join(await realpath(dirname(store)), basename(store));
	lock.assertHeld();
	await replaceAtomically(target, approvedStoreText(kept), 0o600);
	return rules.length - kept.length;
}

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

export async function answerRememberedPermissions(
	agentDir: string | undefined,
	command: Command,
): Promise<RpcResponse> {
	const { id, cwd } = command;
	if (typeof cwd !== "string" || !isAbsolute(cwd))
		return refusal(command, RPC_ERROR_INVALID_ARGUMENT, `${command.type} needs cwd, the project's absolute folder.`);
	if (agentDir === undefined)
		return refusal(command, RPC_ERROR_REMEMBERED_PERMISSIONS_UNAVAILABLE, "This host keeps no agent directory.");
	try {
		if (command.type === "list_remembered_permissions") {
			const rules = await listRememberedPermissions(agentDir, cwd);
			return { id, type: "response", command: command.type, success: true, data: { rules } };
		}
		const rule = named(command);
		if (rule === undefined)
			return refusal(command, RPC_ERROR_INVALID_ARGUMENT, "Name either permission and pattern, or all: true.");
		const removed = await removeRememberedPermissions(agentDir, cwd, rule);
		return { id, type: "response", command: command.type, success: true, data: { removed } };
	} catch (cause) {
		return refusal(
			command,
			RPC_ERROR_REMEMBERED_PERMISSIONS_UNAVAILABLE,
			cause instanceof Error ? cause.message : String(cause),
		);
	}
}
