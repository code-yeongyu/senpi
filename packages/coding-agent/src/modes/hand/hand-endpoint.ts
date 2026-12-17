/**
 * The hand engine on one transport (senpi#5840): agent-core's remote executor (with its device file channel) on every
 * lane but `loop-hooks`, and the scopes' loop hooks on that lane. `--hand` serves it for the device it serves now
 * (`hand-device-links.ts`), the RPC host's `hand_link` for each hosted session over relayed packet batches (R3).
 */
import {
	createRemoteExecutor,
	type HandAuthority,
	type HandEpochFence,
	type HostGate,
	serveLoopHooks,
	type Transport,
} from "@earendil-works/pi-agent-core";
import type { LooplessHand } from "../rpc/remote-executor-scope.ts";

type FrameHandler = Parameters<Transport["onFrame"]>[0];

/** The lane the loop hooks of a hand's scopes travel on; every other lane is the remote executor's. */
export const HAND_LOOP_HOOK_LANE = "loop-hooks";

/**
 * One transport seen as several: frames on each named lane go to that lane's view, every other frame to `rest`. A
 * view's `close` only stops its own frames; the transport outlives the services served on it.
 */
export function splitLanes<Lane extends string>(
	transport: Transport,
	lanes: readonly Lane[],
): { readonly lane: (name: Lane) => Transport; readonly rest: Transport } {
	const handlers = new Map<string, FrameHandler>();
	const named = new Set<string>(lanes);
	const REST = "";
	transport.onFrame((frame) => handlers.get(named.has(frame.lane) ? frame.lane : REST)?.(frame));
	const view = (key: string): Transport => ({
		send: (to, payload) => transport.send(to, payload),
		onFrame: (handler) => void handlers.set(key, handler),
		inFlight: (to) => transport.inFlight(to),
		close: () => void handlers.delete(key),
	});
	return { lane: view, rest: view(REST) };
}

export interface HandEndpointOptions {
	readonly transport: Transport;
	readonly openScope: LooplessHand["openScope"];
	readonly loopHooks: LooplessHand["loopHooks"];
	readonly authority: HandAuthority;
	/** The hand's epoch floors (S35); without it a floor is refused `epoch_unsupported`. */
	readonly fence?: HandEpochFence;
	/** The host's own approval of each call (required for a `relayed` authority, see agent-core `HostGate`). */
	readonly hostGate?: HostGate;
	readonly report: (message: string) => void;
}

export interface HandEndpoint {
	/** Stops the loop hooks, then the executor: running calls are aborted and its scopes disposed. The transport stays. */
	close(): Promise<void>;
}

export function createHandEndpoint(options: HandEndpointOptions): HandEndpoint {
	const { report } = options;
	const lanes = splitLanes(options.transport, [HAND_LOOP_HOOK_LANE]);
	const executor = createRemoteExecutor({
		authority: options.authority,
		fileChannel: true,
		transport: lanes.rest,
		openScope: options.openScope,
		...(options.fence === undefined ? {} : { fence: options.fence }),
		...(options.hostGate === undefined ? {} : { hostGate: options.hostGate }),
		onFault: (error) => report(`call fault: ${String(error)}`),
	});
	const loopHooks = serveLoopHooks({
		transport: lanes.lane(HAND_LOOP_HOOK_LANE),
		lane: HAND_LOOP_HOOK_LANE,
		run: options.loopHooks,
		onFault: (error) => report(`loop hook fault: ${String(error)}`),
	});
	return {
		async close() {
			loopHooks.close();
			await executor.close();
		},
	};
}
