import { randomUUID } from "node:crypto";
import type { SessionSpawnRecord } from "../../core/session-spawn-attestation.ts";
import { bindSpawnObserver } from "../../core/session-spawn-observer.ts";
import { hostGeneration, hostInstanceId } from "./protocol-identity.ts";
import type { RpcSessionEntry } from "./session-registry-types.ts";

const MAX_ACTIVE_ROWS = 256;
const EXIT_HISTORY = 64;

/** A launch id is local to one stream. Even a verified pid is not authority to signal a process. */
export type RpcSessionSpawn = { readonly spawnId: number; readonly pid: number } & (
	| { readonly attestation: "pending" | "unavailable" }
	| ({ readonly attestation: "verified" } & Pick<
			SessionSpawnRecord,
			"startedAtMs" | "bootId" | "hostPid" | "hostStartedAtMs"
	  >)
);

interface StreamPosition {
	readonly hostInstanceId: string;
	readonly hostGeneration: string;
	readonly durableSessionId: string;
	readonly streamId: string;
	readonly seq: number;
}

export interface RpcSessionSpawnSnapshot extends StreamPosition {
	readonly active: readonly RpcSessionSpawn[];
	readonly exited: readonly RpcSessionSpawn[];
	readonly omittedActive: number;
	readonly omittedExited: number;
}

export interface RpcSessionSpawnEvent extends StreamPosition {
	readonly type: "session_spawn";
	readonly sessionId: string;
	readonly phase: "launched" | "identified" | "exited";
	readonly spawn: RpcSessionSpawn;
}

type SpawnEventSink = (event: Omit<RpcSessionSpawnEvent, "sessionId">, watching: () => boolean) => void;

/** Owned by one opening, including the interval between a retained detach and a fresh attachment. */
export class SessionSpawnInventory {
	readonly durableSessionId: string;
	private readonly streamId = randomUUID();
	private readonly hostInstanceId = hostInstanceId();
	private readonly hostGeneration = String(hostGeneration(process.env));
	private readonly active = new Map<number, RpcSessionSpawn>();
	private readonly exited: RpcSessionSpawn[] = [];
	private omittedExited = 0;
	private seq = 0;
	private nextId = 0;
	private retired = false;
	private readonly watchers = new Map<string, SpawnEventSink>();

	constructor(entry: RpcSessionEntry, durableSessionId: string) {
		this.durableSessionId = durableSessionId;
		bindSpawnObserver(entry.scope, this);
	}

	private position(): StreamPosition {
		return {
			hostInstanceId: this.hostInstanceId,
			hostGeneration: this.hostGeneration,
			durableSessionId: this.durableSessionId,
			streamId: this.streamId,
			seq: this.seq,
		};
	}

	snapshot(): RpcSessionSpawnSnapshot {
		const active: RpcSessionSpawn[] = [];
		for (const row of this.active.values()) {
			active.push(row);
			if (active.length === MAX_ACTIVE_ROWS) break;
		}
		return {
			...this.position(),
			active,
			exited: this.exited.slice(),
			omittedActive: this.active.size - active.length,
			omittedExited: this.omittedExited,
		};
	}

	private emit(phase: RpcSessionSpawnEvent["phase"], spawn: RpcSessionSpawn): void {
		this.seq++;
		const event = { type: "session_spawn", ...this.position(), phase, spawn } as const;
		for (const [connection, sink] of this.watchers) {
			try {
				sink(event, () => this.watchers.get(connection) === sink);
			} catch {
				// A broken transport loses its subscription. It cannot interrupt a launch or another watcher.
				this.watchers.delete(connection);
			}
		}
	}

	watch(connection: string, sink: SpawnEventSink): void {
		if (this.retired) return;
		this.watchers.set(connection, sink);
	}

	unwatch(connection: string): void {
		this.watchers.delete(connection);
	}

	launched(pid: number) {
		if (this.retired) return undefined;
		const spawnId = ++this.nextId;
		const pending = { spawnId, pid, attestation: "pending" } as const;
		this.active.set(spawnId, pending);
		this.emit("launched", pending);
		return {
			identified: (record: SessionSpawnRecord | undefined) => {
				// A short-lived command can exit before its kernel read or record write finishes.
				// Update that exact receipt in place, never resurrect it or reinsert an evicted row.
				const live = this.active.get(spawnId) === pending;
				const past = live ? -1 : this.exited.indexOf(pending);
				if (!live && past === -1) return;
				const row: RpcSessionSpawn =
					record === undefined
						? { spawnId, pid, attestation: "unavailable" }
						: {
								spawnId,
								pid,
								attestation: "verified",
								startedAtMs: record.startedAtMs,
								bootId: record.bootId,
								hostPid: record.hostPid,
								hostStartedAtMs: record.hostStartedAtMs,
							};
				if (live) this.active.set(spawnId, row);
				else this.exited[past] = row;
				this.emit("identified", row);
			},
			exited: () => {
				const row = this.active.get(spawnId);
				if (row === undefined) return;
				this.active.delete(spawnId);
				this.exited.push(row);
				if (this.exited.length > EXIT_HISTORY) {
					this.exited.shift();
					this.omittedExited++;
				}
				this.emit("exited", row);
				if (this.retired && !this.active.size) this.reportOutstanding();
			},
		};
	}

	// Late receipts settle here, never on the new stream. An outstanding root is not evidence of exit.
	retire(): void {
		this.retired = true;
		this.watchers.clear();
		if (this.active.size) this.reportOutstanding();
	}

	private reportOutstanding(): void {
		process.stderr.write(
			`senpi rpc retired spawn stream ${this.streamId}: ${this.active.size} outstanding launch receipts\n`,
		);
	}
}
