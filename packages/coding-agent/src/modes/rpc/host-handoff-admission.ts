/**
 * The running host's own say over a generation handoff (senpi#7044), and the GRANT that say produces.
 *
 * The older-engine refusal of senpi#7018 runs in the requester, so a requester without it (any client released before
 * it) could hand a newer host down to its older engine. The host now judges the successor itself, and a verdict alone
 * is not enough: a requester that ignores a refusal must not be able to drain the host anyway. Two records give the
 * host that say, and only the second one drains:
 *
 * - `admit_handoff { successor_engine, allow_downgrade?, downgrade_consent? }` asks before a requester spawns anything.
 *   The host answers with the same ordering rule its idle handover applies (`olderEngineDetail`, senpi CalVer only). An
 *   admission is a GRANT: `{ admitted: true, admission_id, expires_in_ms }`, held for the connection it was asked on and
 *   BOUND to the engine it admitted. `allow_downgrade` counts only with the operator's consent record in this
 *   generation's directory (`host-downgrade-consent.ts`); without it the flag is ignored, logged, and the successor is
 *   judged like any other.
 * - `drain_for_handoff { admission_id }` is the drain request itself. It is honoured only for the live grant of the
 *   connection it arrives on, and uses that grant up; anything else is refused `unknown_admission` and drains nothing.
 *   The stated engine is then checked against the real one: the generation that now answers on the public socket must
 *   report the engine the grant admitted (`host-public-owner.ts`), or the drain is refused `successor_mismatch`. A host
 *   still answering its public socket itself (no successor took it: an ensure retiring a flat-record host) drains only
 *   while it holds no session.
 *
 * The grant is bound to the CONNECTION, because a signal carries nothing: SIGUSR1 cannot say which admission it acts on
 * and any process of the same user can send one, so a host that answers these records ignores a bare SIGUSR1
 * (`host-drain-channels.ts`). The admitting connection reaches the very process that admitted even after the public
 * name moved to the successor; it ends when the requester gives up or dies, and the grant ends with it. A grant also
 * expires: it outlives the successor start it admitted (`STARTUP_DECISION_BUDGET_MS`) and nothing longer.
 *
 * A host that answers them advertises `handoff_admission` INSTEAD of `generation_handoff`, the capability a client from
 * before the fix reads before it spawns or signals anything, so that client refuses `handoff_unsupported` on its own.
 * Both records are answered with `success: true` whatever the verdict, like `begin_handover`.
 */
import { randomUUID } from "node:crypto";
import { type EngineBuildIdentity, engineIdentityOf, olderEngineDetail } from "../../core/engine-build-identity.ts";
import { parseEngineOrdinal } from "./host-protocol-info.ts";
import type { PublicSocketOwner } from "./host-public-owner.ts";

export const ADMIT_HANDOFF_COMMAND = "admit_handoff";
export const DRAIN_FOR_HANDOFF_COMMAND = "drain_for_handoff";

/** How long an unused grant stays live on its connection: the successor start it admitted (`STARTUP_DECISION_BUDGET_MS`, 180 s) plus a margin. */
export const HANDOFF_ADMISSION_TTL_MS = 240_000;

/** A requester's stated engine `{ text, ordinal }`: `undefined` when it sent none, `null` when what it sent is malformed. */
export function parseWireEngine(value: unknown): EngineBuildIdentity | undefined | null {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
	const { text, ordinal } = value as Record<string, unknown>;
	if (typeof text !== "string") return null;
	const parsed = parseEngineOrdinal(ordinal);
	return parsed === undefined ? null : engineIdentityOf(text, parsed);
}

export type HandoffAdmission =
	| { readonly admitted: true }
	| { readonly refused: "older_engine" | "invalid_request"; readonly detail: string };

/**
 * The host's verdict on a successor engine a requester stated, judged against this host's own `engine`.
 * `downgradeAuthorized`: the request said `allow_downgrade` AND presented the operator's consent.
 */
function judgeHandoffAdmission(
	record: Readonly<Record<string, unknown>>,
	engine: EngineBuildIdentity,
	downgradeAuthorized: boolean,
): HandoffAdmission {
	const allowDowngrade = record.allow_downgrade;
	if (allowDowngrade !== undefined && typeof allowDowngrade !== "boolean") {
		return { refused: "invalid_request", detail: "allow_downgrade must be a boolean" };
	}
	const successor = parseWireEngine(record.successor_engine);
	if (successor === null) {
		return { refused: "invalid_request", detail: "successor_engine must be { text, ordinal: [y, m, d, n, epoch] }" };
	}
	if (downgradeAuthorized) return { admitted: true };
	const detail =
		successor === undefined
			? `the requester did not state its successor's engine, so it cannot be proven not older than this host's ${engine.text}`
			: olderEngineDetail(successor, engine);
	return detail === undefined ? { admitted: true } : { refused: "older_engine", detail };
}

export interface HandoffAdmissionHooks {
	/** This host's own engine: the side every successor is compared with. */
	readonly engine: EngineBuildIdentity;
	/** Starts the drain for the grant used up, after its answer is delivered; once per grant. */
	readonly drain: (admitted: AdmittedDrain) => void;
	readonly log: (line: string) => void;
	/** Whether `nonce` names the operator's fresh downgrade consent in this generation's directory; uses it up. */
	readonly consent: (nonce: unknown) => Promise<boolean>;
	/** Who answers on this host's public socket now: `self` while it is still this host. */
	readonly publicOwner: () => Promise<(PublicSocketOwner & { readonly self: boolean }) | undefined>;
	/** The sessions this host holds; it drains with no successor in place only when there are none. */
	readonly sessionCount: () => number;
	/** The clock grants expire on; tests move it. */
	readonly now?: () => number;
}

/** The grant a drain was admitted by: the host's own record of what may start from that drain (senpi#7044). */
export interface AdmittedDrain {
	readonly id: string;
	readonly expiresAt: number;
	/** The engine admitted; `undefined` only for an operator's downgrade whose binary stated none. */
	readonly engine: EngineBuildIdentity | undefined;
}

/** The grants this host issued, one per connection: asking again on a connection replaces what it held. */
export class HostHandoffAdmissions {
	private readonly hooks: HandoffAdmissionHooks;
	private readonly grants = new Map<string, AdmittedDrain>();

	constructor(hooks: HandoffAdmissionHooks) {
		this.hooks = hooks;
	}

	/** The answer to an `admit_handoff` record received on `connection`. A refusal clears what the connection held. */
	async admit(record: Readonly<Record<string, unknown>>, connection: string): Promise<Record<string, unknown>> {
		const { engine, log } = this.hooks;
		const authorized = record.allow_downgrade === true && (await this.hooks.consent(record.downgrade_consent));
		if (record.allow_downgrade === true && !authorized) {
			log(
				"allow_downgrade ignored: no operator consent in this generation's directory backs it (only an operator's host handoff --allow-downgrade records one); judging the successor engine as stated",
			);
		}
		const verdict = judgeHandoffAdmission(record, engine, authorized);
		if ("refused" in verdict) {
			this.grants.delete(connection);
			log(`handoff admission refused (${verdict.refused}): ${verdict.detail}`);
			return answer(record, verdict);
		}
		const successor = parseWireEngine(record.successor_engine) ?? undefined;
		const grant = { id: randomUUID(), expiresAt: this.now() + HANDOFF_ADMISSION_TTL_MS, engine: successor };
		this.grants.set(connection, grant);
		const stated = successor?.text ?? "unstated";
		log(
			authorized
				? `handoff admitted by the operator's allow_downgrade: successor engine ${stated} replaces this host's ${engine.text} (admission ${grant.id})`
				: `handoff admitted: successor engine ${stated} (admission ${grant.id})`,
		);
		return answer(record, { admitted: true, admission_id: grant.id, expires_in_ms: HANDOFF_ADMISSION_TTL_MS });
	}

	/**
	 * Answers a `drain_for_handoff` record through `deliver`, then drains when it presented the live grant of its own
	 * connection. The answer goes first: a host with nothing open leaves the moment it drains.
	 */
	async drain(
		record: Readonly<Record<string, unknown>>,
		connection: string,
		deliver: (answer: object) => Promise<void>,
	): Promise<void> {
		const grant = this.grants.get(connection);
		if (grant === undefined || record.admission_id !== grant.id || this.now() >= grant.expiresAt) {
			if (grant !== undefined && this.now() >= grant.expiresAt) this.grants.delete(connection);
			this.hooks.log("drain_for_handoff refused: it presents no live admission of its connection; still serving");
			await deliver(
				answer(record, {
					refused: "unknown_admission",
					detail: "this connection holds no live admission with that id; ask admit_handoff again",
				}),
			);
			return;
		}
		this.grants.delete(connection);
		const mismatch = await this.successorMismatch(grant);
		if (mismatch !== undefined) {
			this.hooks.log(`drain_for_handoff refused for admission ${grant.id}: ${mismatch}; still serving`);
			await deliver(answer(record, { refused: "successor_mismatch", detail: mismatch }));
			return;
		}
		this.hooks.log(
			`draining for the admitted handoff ${grant.id} (successor engine ${grant.engine?.text ?? "unstated"})`,
		);
		await deliver(answer(record, { draining: true }));
		this.hooks.drain(grant);
	}

	/** Why the generation now on the public socket is not the one `grant` admitted, or `undefined` when it is. */
	private async successorMismatch(grant: AdmittedDrain): Promise<string | undefined> {
		const owner = await this.hooks.publicOwner();
		if (owner === undefined)
			return "nothing answers on the public socket, so no successor can be shown to run the admitted engine";
		if (owner.self) {
			const sessions = this.hooks.sessionCount();
			return sessions === 0
				? undefined
				: `no successor owns the public socket yet and this host holds ${sessions} session${sessions === 1 ? "" : "s"}`;
		}
		if (grant.engine === undefined) return undefined;
		if (owner.engine !== undefined && sameEngine(owner.engine, grant.engine)) return undefined;
		return `the generation that took the public socket reports engine ${owner.engine?.text ?? "none"}, not the ${grant.engine.text} this host admitted`;
	}

	/** A connection that ended takes its grant with it. */
	release(connection: string): void {
		this.grants.delete(connection);
	}

	private now(): number {
		return (this.hooks.now ?? Date.now)();
	}
}

/** What a host that cannot hand off answers to either record: there is no drain to admit. */
export function handoffUnsupportedAnswer(record: Readonly<Record<string, unknown>>): Record<string, unknown> {
	return answer(record, { refused: "handoff_unsupported", detail: "this host cannot drain into a successor" });
}

function sameEngine(a: EngineBuildIdentity, b: EngineBuildIdentity): boolean {
	return a.text === b.text && a.ordinal.every((part, index) => part === b.ordinal[index]);
}

function answer(record: Readonly<Record<string, unknown>>, data: Record<string, unknown>): Record<string, unknown> {
	return {
		...(typeof record.id === "string" && { id: record.id }),
		type: "response",
		command: record.type,
		success: true,
		data,
	};
}
