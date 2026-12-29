/**
 * `list_remembered_permissions` / `remove_remembered_permission` (senpi#8870): the "Always allow" rules a project's
 * person has given, for a settings screen. Both name the project's folder and need no open session; every open session
 * of the project re-reads the store on its next decision, so a removed rule asks again there.
 */
import { access, mkdir, realpath, writeFile } from "node:fs/promises";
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
import {
	isLaunchApprovedFolder,
	isLaunchTrustRefused,
	isPersonTrustedFolder,
	learnProjectFolder,
} from "../../core/session-project-trust.ts";
import { ProjectTrustStore, readSavedProjectTrust } from "../../core/trust-manager.ts";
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

/** Whether the person trusted the project; `--no-approve` and a trust store that cannot be read say no. */
async function trustedByPerson(agentDir: string, projectDir: string): Promise<boolean> {
	if (isLaunchTrustRefused()) return false;
	const key = await learnProjectFolder(projectDir);
	if (isLaunchApprovedFolder(projectDir) || isPersonTrustedFolder(projectDir, agentDir)) return true;
	return readSavedProjectTrust(new ProjectTrustStore(agentDir), key).then(
		(saved) => saved === true,
		() => false,
	);
}

/**
 * The rules the project's store holds, each once. Before the first load of a project the person trusted, they are in the
 * legacy file, which lies in the project; without that trust its lines are nobody's answers.
 */
async function rulesOf(agentDir: string, store: string, projectDir: string): Promise<Rule[]> {
	let rules: Rule[];
	const text = await textOf(store);
	if (text !== undefined) rules = parseApprovedRules(text);
	else if ((await exists(migratedMarkerPath(store))) || !(await trustedByPerson(agentDir, projectDir))) rules = [];
	else rules = parseApprovedRules((await textOf(getLegacyPermissionsPath(projectDir))) ?? "", false);
	return [...new Map(rules.map((rule) => [JSON.stringify([rule.permission, rule.pattern]), rule])).values()];
}

/** Throws when the store cannot be read: a person must not be shown "none" for rules that still hold. */
export async function listRememberedPermissions(agentDir: string, projectDir: string): Promise<RememberedPermission[]> {
	const store = await storeOf(agentDir, projectDir);
	const rules = await rulesOf(agentDir, store, projectDir);
	// As the next session would load them: a store that took a legacy file in counts only with the person's trust.
	if ((await exists(migratedMarkerPath(store))) && !(await trustedByPerson(agentDir, projectDir))) return [];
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
		if ((await rulesOf(agentDir, store, projectDir)).length === 0) return 0;
		await mkdir(dirname(store), { recursive: true });
		// About three seconds; a change of the store takes milliseconds.
		const retries = { retries: 30, factor: 1, minTimeout: 100, maxTimeout: 100 };
		const lock = await lockWithLossHandling(store, { ...approvedStoreLock(store), retries });
		try {
			return await removeLocked(lock, agentDir, store, projectDir, remove);
		} finally {
			await lock.release();
		}
	});
}

async function removeLocked(
	lock: HeldFileLock,
	agentDir: string,
	store: string,
	projectDir: string,
	remove: RememberedPermission | "all",
): Promise<number> {
	const rules = await rulesOf(agentDir, store, projectDir);
	const kept =
		remove === "all"
			? []
			: rules.filter((rule) => rule.permission !== remove.permission || rule.pattern !== remove.pattern);
	if (kept.length === rules.length) return 0;
	// Writing the store also settles the legacy file: it is never imported once the store exists.
	const target = join(await realpath(dirname(store)), basename(store));
	lock.assertHeld();
	// Lines kept from the legacy file are taken over here, as a load does it: they count only with the person's trust.
	if (!(await exists(store))) await writeFile(migratedMarkerPath(store), "");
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
