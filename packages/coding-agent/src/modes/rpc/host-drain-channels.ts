/**
 * How a drain request reaches a socket host, and which requests it honours (senpi#7044).
 *
 * - The supervisor's RELAY (`host-drain-request.json`, host-stop-intent.ts) is honoured: the supervisor decided the
 *   drain (`host stop --drain`, a lost public entry, a handoff this host admitted). It lies in this generation's
 *   directory, or in the supervisor's own private directory when that one could not take it.
 * - SIGUSR1 is only that relay's immediate wake. One that no relayed request backs is ignored and logged: it used to
 *   BE the drain request, which let any process of the same user drain this host for a handoff it had refused.
 * - An ADMITTED handoff (`drain_for_handoff`, host-handoff-admission.ts) goes through the supervisor too: the host
 *   writes its own generation's drain request, so the supervisor stops admitting before its host leaves, in the order
 *   a drain always had. A host with no supervisor drains itself.
 *
 * The drain request FILE carries no admission: any process of the same user can write one, and `host stop --drain`
 * does. So no successor starts from a drain this host did not admit. Every drain first marks the endpoint's owner token
 * as retiring (`retireEndpoint`), while this generation still owns the public name: from a drain no grant backs, no
 * successor adopts that name, and from an admitted one only a successor running the admitted engine, until the grant
 * expires. The grant is the one this host validated itself, in this process; nothing read from a file stands for it.
 * A generation whose name a successor already took (the ordinary handoff, which adopts before it asks the drain) leaves
 * the token alone.
 */
import type { AdmittedDrain } from "./host-handoff-admission.ts";
import { type EndpointRetirement, retireEndpoint } from "./host-endpoint-owner.ts";
import { hostWatchdogBinding } from "./host-internal-transport.ts";
import {
	type HostDrainRequest,
	hostChildGeneration,
	readDrainRequest,
	supervisorDrainRelayFile,
	watchDrainRequest,
	writeDrainRequest,
} from "./host-stop-intent.ts";
import { writeJsonAtomic } from "./host-state-json.ts";
import { errorMessage } from "./host-supervisor-log.ts";

export interface HostDrainChannels {
	/** Starts the drain of a handoff this host admitted. */
	drainForAdmittedHandoff(admitted: AdmittedDrain): void;
	/** Run once the drain holds the open sessions: tells whoever asked for it (`drainHost`). */
	reportHeld(): Promise<void>;
	/** Run as every drain begins: marks what may start from it, unless an admitted drain already did. */
	retireEndpoint(): Promise<void>;
}

export function armHostDrainChannels(host: {
	/** The host's own drain; calling it again while draining only rescans. */
	readonly drain: () => void;
	readonly draining: () => boolean;
	readonly log: (message: string) => void;
	/** The public name this host serves and its own generation: the owner token it may mark. */
	readonly endpoint: () => { readonly socket: string; readonly instanceId: string };
}): HostDrainChannels {
	let retired: "admitted" | "unadmitted" | undefined;
	const retire = async (kind: "admitted" | "unadmitted", retiring: EndpointRetirement): Promise<void> => {
		const { socket, instanceId } = host.endpoint();
		try {
			if (!(await retireEndpoint(socket, instanceId, retiring))) return;
			retired = kind;
			host.log(
				kind === "admitted"
					? `retiring for admission ${retiring.admission?.id}: only its admitted successor may take ${socket}`
					: `retiring with no admission: no successor may start from this drain; ${socket} stays this generation's until it exits`,
			);
		} catch (cause) {
			host.log(`could not mark the endpoint as retiring: ${errorMessage(cause)}`);
		}
	};
	const generation = hostChildGeneration();
	if (generation !== undefined) watchDrainRequest(generation.childDrainRequestFile, host.drain);
	const supervisorDir = hostWatchdogBinding()?.scratchDir;
	const relays =
		generation === undefined
			? []
			: [
					generation.childDrainRequestFile,
					...(supervisorDir === undefined ? [] : [supervisorDrainRelayFile(supervisorDir)]),
				];
	if (process.platform !== "win32") {
		process.on("SIGUSR1", () => {
			if (host.draining()) return host.drain();
			void relayedDrain(relays).then((request) => {
				if (request !== undefined) host.drain();
				else
					host.log(
						"ignored SIGUSR1: no drain request backs it (a handoff is admitted, not signalled); still serving",
					);
			});
		});
	}
	return {
		drainForAdmittedHandoff: (admitted) => {
			const { id, expiresAt: until, engine } = admitted;
			// Marked before the supervisor hears of the drain, so the relay that follows finds it admitted.
			void retire("admitted", { admission: { id, until, ...(engine !== undefined && { engine }) } }).then(() => {
				if (generation === undefined) return host.drain();
				return writeDrainRequest(generation.drainRequestFile, {
					sender: { pid: process.pid, kind: "handoff" },
					reason: "admitted_handoff",
				}).catch((cause: unknown) => {
					host.log(`could not ask the supervisor to drain (${errorMessage(cause)}); draining this host alone`);
					host.drain();
				});
			});
		},
		reportHeld: async () => {
			if (generation === undefined) return;
			await writeJsonAtomic(generation.drainHeldFile, { pid: process.pid, at: new Date().toISOString() }).catch(
				(cause: unknown) => host.log(`could not report the drain's holds: ${errorMessage(cause)}`),
			);
		},
		retireEndpoint: () => (retired === undefined ? retire("unadmitted", {}) : Promise.resolve()),
	};
}

/** The first request relayed through `files`; a file that is absent or does not parse relays nothing. */
async function relayedDrain(files: readonly string[]): Promise<HostDrainRequest | undefined> {
	for (const file of files) {
		const request = await readDrainRequest(file);
		if (request !== undefined) return request;
	}
	return undefined;
}
