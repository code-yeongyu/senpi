/**
 * Who serves a generation's public socket now, and whether this generation may drain into it (senpi#7044).
 *
 * The engine a host admits is the one a requester STATED, so the host checks it against the engine the generation that
 * took its public socket reports for itself, its own `get_protocol_info` answer. Two drains read it:
 *
 * - `drain_for_handoff` (`host-handoff-admission.ts`) drains only when that engine is the one the grant admitted;
 * - the supervisor's drain on losing its public entry (`host-lifecycle-drain.ts`) keeps serving when the generation
 *   that took the name reports an engine older than this one or one it cannot order. Only an admitted handoff (an
 *   operator's downgrade among them) or an operator's `host stop --drain` hands this host's sessions to it then.
 *
 * Evidence decides, as everywhere in supersession: a name that nobody answers on (#1893: a client that binds its own
 * entry and sends nothing) is no engine to refuse, so that loss still drains. The supervisor loads this module only on
 * a lost entry (rpc `AGENTS.md`), keeping the socket client out of its startup graph.
 */
import {
	type EngineBuildIdentity,
	engineBuildIdentity,
	engineIdentityOf,
	olderEngineDetail,
} from "../../core/engine-build-identity.ts";
import { OBSERVE_REQUEST_FIELD } from "./host-observe-request.ts";
import { parseEngineOrdinal } from "./host-protocol-info.ts";
import { isRecord, requestOnSocket } from "./host-socket-request.ts";

const OWNER_PROBE_TIMEOUT_MS = 2_000;

/** What the public socket's owner says about itself; `engine` is absent when its answer names none. */
export interface PublicSocketOwner {
	readonly instanceId: string | undefined;
	readonly engine: EngineBuildIdentity | undefined;
}

/** The answering owner of `socket`, or `undefined` when nothing usable answers (an unprovable host included). */
export async function readPublicSocketOwner(socket: string): Promise<PublicSocketOwner | undefined> {
	const answer = await requestOnSocket(
		socket,
		{ type: "get_protocol_info", [OBSERVE_REQUEST_FIELD]: true },
		OWNER_PROBE_TIMEOUT_MS,
	).catch(() => undefined);
	if (!isRecord(answer)) return undefined;
	const ordinal = parseEngineOrdinal(answer.engineOrdinal);
	return {
		instanceId: typeof answer.instanceId === "string" ? answer.instanceId : undefined,
		engine:
			typeof answer.engineVersion === "string" && ordinal !== undefined
				? engineIdentityOf(answer.engineVersion, ordinal)
				: undefined,
	};
}

/**
 * Why this generation must keep serving rather than drain into `replacer`, or `undefined` when it may drain: the
 * replacer answered and its engine is older than `own` (this process's build), cannot be ordered against it, or is not
 * stated at all.
 */
export function replacerDowngradeDetail(
	replacer: PublicSocketOwner | undefined,
	own: EngineBuildIdentity = engineBuildIdentity(),
): string | undefined {
	if (replacer === undefined) return undefined;
	if (replacer.engine === undefined) {
		return `the generation that took the public socket states no engine, so it cannot be ordered against this host's ${own.text}`;
	}
	return olderEngineDetail(replacer.engine, own);
}
