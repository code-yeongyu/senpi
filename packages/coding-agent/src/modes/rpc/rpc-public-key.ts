import { randomBytes, randomUUID } from "node:crypto";
import { constants, type Stats, unlinkSync } from "node:fs";
import * as fs from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import {
	ProcessIdentityUnreadableError,
	processIsLive,
	processMatchesPidFile,
	readProcessStartTime,
} from "../../utils/process-identity.ts";
import { authRecord, RPC_AUTH_HEX, RPC_LAUNCH_ID, RpcEndpointAuthError } from "./rpc-auth-proof.ts";
import { restrictDirectoryToCurrentUser } from "./rpc-key-dir-acl.ts";
import { syncDirectory } from "./socket-transport.ts";

const MAX_KEY_RECORD_BYTES = 4096;

/**
 * Key-root rule (#3795, shared with the desktop and omo clients): `<root>` and `<root>/rpc` are checked at their
 * realpath and must be directories owned by this user with no group/other write (0755 is fine); `<root>/rpc/keys`
 * itself must be a real (non-symlink) directory owned by this user with mode exactly 0700. A Windows stat carries no
 * owner or mode bits: there each must be a real directory, and publication gives `rpc\keys` an owner-only DACL
 * (senpi#7571).
 */
export async function checkRpcKeyDirectory(path: string, privateKeys = false): Promise<void> {
	const checked = privateKeys ? path : await fs.realpath(path);
	const problem = keyDirectoryProblem(await fs.lstat(checked), checked, privateKeys);
	if (problem !== undefined) throw new RpcEndpointAuthError("unsafe_key_record", `${checked} ${problem}`);
}

/** What is wrong with one key-root directory, worded so the message names the fix (senpi#3815 review L6). */
function keyDirectoryProblem(info: Stats, path: string, privateKeys: boolean): string | undefined {
	if (!info.isDirectory()) return "is not a directory";
	if (process.platform === "win32") return undefined;
	if (info.uid !== process.getuid?.()) return "is not owned by this user";
	const mode = info.mode & 0o7777;
	if (privateKeys)
		return mode === 0o700 ? undefined : `must be mode 0700 (is 0${mode.toString(8)}); run: chmod 700 ${path}`;
	return (mode & 0o022) === 0 ? undefined : `is writable by group or others; run: chmod go-w ${path}`;
}

/** A key record file this user owns with mode 0600; on Windows the owner-only DACL of `rpc\keys` stands for both. */
function privateRecord(info: Stats): boolean {
	return (
		info.isFile() &&
		(process.platform === "win32" || (info.uid === process.getuid?.() && (info.mode & 0o7777) === 0o600))
	);
}

async function checkRpcKeyParents(root: string): Promise<void> {
	await checkRpcKeyDirectory(root);
	await checkRpcKeyDirectory(join(root, "rpc"));
}

export async function readRpcKeyRecord(
	root: string,
	launchId: string,
): Promise<Readonly<Record<string, unknown>> | undefined> {
	if (!RPC_LAUNCH_ID.test(launchId))
		throw new RpcEndpointAuthError("unsafe_key_record", `invalid launch id under ${root}`);
	const path = join(root, "rpc", "keys", launchId);
	try {
		await checkRpcKeyParents(root);
		await checkRpcKeyDirectory(join(root, "rpc", "keys"), true);
		const handle = await fs.open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
		try {
			const info = await handle.stat();
			if (!privateRecord(info) || info.size > MAX_KEY_RECORD_BYTES)
				throw new RpcEndpointAuthError("unsafe_key_record", path);
			const record = authRecord(JSON.parse(await handle.readFile("utf8")));
			if (
				record?.version !== 1 ||
				record.launch_id !== launchId ||
				typeof record.key !== "string" ||
				!RPC_AUTH_HEX.test(record.key)
			)
				throw new RpcEndpointAuthError("unsafe_key_record", path);
			return record;
		} finally {
			await handle.close();
		}
	} catch (cause) {
		if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return undefined;
		if (cause instanceof RpcEndpointAuthError) throw cause;
		throw new RpcEndpointAuthError("unsafe_key_record", path, { cause });
	}
}

/** One public binder owns one in-memory key; it never reads a key back from disk. */
export class RpcPublicEndpoint {
	readonly key = randomBytes(32);
	readonly launchId = randomUUID();
	readonly recordPath: string;
	readonly ready: Promise<void>;
	/** Where the record is written before it gets its name. gc reads the writer's pid from it. */
	private readonly stagedPath: string;
	/** The files this endpoint created and has not removed. An exit of the process takes them along. */
	private readonly files = new Set<string>();
	private readonly publication = Promise.withResolvers<void>();
	private disposed = false;
	private readonly exitCleanup = () => {
		for (const path of this.files) {
			try {
				unlinkSync(path);
			} catch (cause) {
				if (!(cause instanceof Error && "code" in cause && cause.code === "ENOENT"))
					process.stderr.write("senpi rpc host: could not remove own endpoint key record\n");
			}
		}
	};

	readonly agentDir: string;
	readonly endpoint: string;

	constructor(agentDir: string, endpoint: string) {
		this.agentDir = agentDir;
		this.endpoint = endpoint;
		this.recordPath = join(agentDir, "rpc", "keys", this.launchId);
		this.stagedPath = join(agentDir, "rpc", "keys", `.${this.launchId}.${process.pid}.tmp`);
		this.ready = this.publication.promise;
		this.ready.catch(() => {});
	}

	async publish(): Promise<void> {
		try {
			await fs.mkdir(join(this.agentDir, "rpc"), { recursive: true, mode: 0o700 });
			await checkRpcKeyParents(this.agentDir);
			const keys = join(this.agentDir, "rpc", "keys");
			await fs.mkdir(keys, { recursive: true, mode: 0o700 });
			// An existing keys directory this user owns is tightened; a symlink or a foreign one is refused.
			const directory = await fs.lstat(keys);
			if (!directory.isDirectory() || (process.platform !== "win32" && directory.uid !== process.getuid?.()))
				throw new RpcEndpointAuthError("unsafe_key_record", keys);
			if (process.platform === "win32") await restrictDirectoryToCurrentUser(keys);
			else if ((directory.mode & 0o7777) !== 0o700) await fs.chmod(keys, 0o700);
			await checkRpcKeyDirectory(keys, true);
			await this.place(
				JSON.stringify({
					version: 1,
					launch_id: this.launchId,
					key: this.key.toString("hex"),
					pid: process.pid,
					// Windows records no start identity, as its host registrations do not (docs/rpc.md).
					process_start: process.platform === "win32" ? null : ((await readProcessStartTime(process.pid)) ?? null),
					endpoint: this.endpoint,
					created_at: new Date().toISOString(),
				}),
			);
			// Some file systems refuse to sync a directory; every running reader sees the record either way.
			if (process.platform !== "win32") await syncDirectory(keys).catch(() => undefined);
			if (this.disposed) await this.dispose();
			this.publication.resolve();
		} catch (cause) {
			const error = new RpcEndpointAuthError(
				"key_publication_failed",
				cause instanceof RpcEndpointAuthError ? cause.message : this.recordPath,
				{ cause },
			);
			this.publication.reject(error);
			throw error;
		}
	}

	/**
	 * Gives the record its name in one step, so a reader of `rpc/keys` finds all of it or nothing (senpi#7739). `link()`
	 * never replaces a file that is already there. A file system without hard links gets the record created in place, as
	 * `ensureEndpointIdentity` does for `endpoint.json`.
	 */
	private async place(record: string): Promise<void> {
		try {
			await this.create(this.stagedPath, record);
			try {
				await fs.link(this.stagedPath, this.recordPath);
				this.files.add(this.recordPath);
			} catch (cause) {
				if (cause instanceof Error && "code" in cause && cause.code === "EEXIST") throw cause;
				await this.create(this.recordPath, record);
			}
		} finally {
			// A staged file that cannot be removed now is left to the exit handler or to gc.
			await this.remove(this.stagedPath).catch(() => undefined);
		}
	}

	/** Creates a file that must not exist yet, and returns once the record in it is synced and its mode is checked. */
	private async create(path: string, record: string): Promise<void> {
		const handle = await fs.open(
			path,
			constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
			0o600,
		);
		if (this.files.size === 0) process.once("exit", this.exitCleanup);
		this.files.add(path);
		try {
			await handle.writeFile(record);
			await handle.sync();
			if (!privateRecord(await handle.stat())) throw new RpcEndpointAuthError("unsafe_key_record", path);
		} catch (cause) {
			await this.remove(path);
			throw cause;
		} finally {
			await handle.close();
		}
	}

	/** Removes a file this endpoint created. One it never created, or removed before, is left alone. */
	private async remove(path: string): Promise<void> {
		if (!this.files.has(path)) return;
		await fs.rm(path, { force: true });
		this.files.delete(path);
		if (this.files.size === 0) process.off("exit", this.exitCleanup);
	}

	/** Removes the record. During a publication there is none yet, so `publish()` calls this again once there is. */
	async dispose(): Promise<void> {
		this.disposed = true;
		await this.remove(this.recordPath);
	}
}

const ENDPOINT_ANSWER_TIMEOUT_MS = 1_000;

/** Whether something accepts a connection on the record's endpoint within the bound; nothing is sent. */
function endpointAnswers(endpoint: string, timeoutMs = ENDPOINT_ANSWER_TIMEOUT_MS): Promise<boolean> {
	return new Promise((resolve) => {
		const socket = createConnection(endpoint);
		const finish = (answered: boolean) => {
			clearTimeout(timer);
			socket.destroy();
			resolve(answered);
		};
		const timer = setTimeout(() => finish(false), timeoutMs);
		socket.once("connect", () => finish(true));
		socket.once("error", () => finish(false));
	});
}

export interface RpcKeyGcProbes {
	readonly isLive?: (pid: number) => boolean;
	readonly endpointAnswers?: (endpoint: string) => Promise<boolean>;
}

/**
 * Unknown process identity keeps a record; only death or observed PID reuse permits collection. A start time that
 * drifted (a Linux `ps lstart` moves with the boot clock, senpi#8005) does not prove reuse while the pid is alive and
 * the record's endpoint still accepts connections: that host is serving, and deleting its record strands its clients.
 * A reused pid that happens to accept connections at the record's endpoint keeps the record too. That is acceptable:
 * the endpoint path is per host and per record, so a process holding exactly that path is the host the record names.
 */
export async function gcRpcPublicKeys(
	agentDir: string,
	budget: { readonly deadline?: number; readonly maxRecords?: number } = {},
	probes: RpcKeyGcProbes = {},
): Promise<void> {
	const isLive = probes.isLive ?? processIsLive;
	const answers = probes.endpointAnswers ?? endpointAnswers;
	const keys = join(agentDir, "rpc", "keys");
	try {
		await checkRpcKeyParents(agentDir);
		await checkRpcKeyDirectory(keys, true);
	} catch (cause) {
		if (cause instanceof RpcEndpointAuthError) return;
		if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return;
		throw cause;
	}
	const names = await fs.readdir(keys).catch((cause: unknown) => {
		if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") return [];
		throw cause;
	});
	let examined = 0;
	for (const name of names) {
		if (Date.now() >= (budget.deadline ?? Infinity) || examined >= (budget.maxRecords ?? Infinity)) break;
		// A host killed while it published leaves its staged file behind.
		const writer = /^\.[a-f0-9-]{36}\.(\d+)\.tmp$/.exec(name)?.[1];
		if (writer !== undefined && !isLive(Number(writer))) await fs.rm(join(keys, name), { force: true });
		if (!RPC_LAUNCH_ID.test(name)) continue;
		examined++;
		try {
			const record = await readRpcKeyRecord(agentDir, name);
			if (
				record === undefined ||
				typeof record.pid !== "number" ||
				!Number.isSafeInteger(record.pid) ||
				record.pid <= 0 ||
				!(record.process_start === null || typeof record.process_start === "string")
			)
				continue;
			if (await processMatchesPidFile({ pid: record.pid, processStartTime: record.process_start })) continue;
			if (isLive(record.pid) && typeof record.endpoint === "string" && (await answers(record.endpoint))) continue;
			await fs.unlink(join(keys, name));
		} catch (cause) {
			if (cause instanceof ProcessIdentityUnreadableError || cause instanceof RpcEndpointAuthError) continue;
			if (cause instanceof Error && "code" in cause && cause.code === "ENOENT") continue;
			throw cause;
		}
	}
}
