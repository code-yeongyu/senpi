/**
 * The handoff admission as the REQUESTER asks for it (senpi#7044): `admit_handoff` before anything is spawned, over a
 * connection it keeps open, and `drain_for_handoff` over that same connection once its successor owns the socket. The
 * connection is what binds the grant (`host-handoff-admission.ts`): closing it gives the grant up, and the drain it
 * carries reaches the host that admitted, whoever serves the public path by then.
 */
import type { EngineBuildIdentity } from "../../core/engine-build-identity.ts";
import { ADMIT_HANDOFF_COMMAND, DRAIN_FOR_HANDOFF_COMMAND } from "./host-handoff-admission.ts";
import { askOnSocket, connectAndAsk, isRecord } from "./host-socket-request.ts";

const ADMISSION_REQUEST_ID = "handoff-admission";
const DRAIN_REQUEST_ID = "handoff-drain";

/**
 * What the host that admitted made of its grant shown back. `gone`: its connection ended with no answer, so it is
 * leaving already (it noticed on its own that it lost the public socket). `unconfirmed`: it refused, or did not answer.
 */
export type AdmittedDrainOutcome = "draining" | "gone" | "unconfirmed";

/** A grant the running host issued, held on the connection it was issued on. */
export interface HeldAdmission {
	drain(timeoutMs: number): Promise<AdmittedDrainOutcome>;
	/** Ends the connection, and with it a grant that was not used. */
	close(): void;
}

export type HandoffAdmissionOutcome =
	| { readonly admitted: true; readonly admission: HeldAdmission }
	| { readonly admitted: false; readonly refused: "older_engine" | "not_admitted"; readonly detail: string };

/**
 * `successorEngine`: the engine the successor binary reported, absent when it reported none (the host then refuses unless
 * the downgrade is allowed). `downgradeConsent`: the nonce of the operator's consent this requester recorded in the
 * running generation's directory; only with it does the request say `allow_downgrade`.
 */
export async function requestHandoffAdmission(
	socket: string,
	terms: { readonly successorEngine: EngineBuildIdentity | undefined; readonly downgradeConsent?: string },
	timeoutMs: number,
): Promise<HandoffAdmissionOutcome> {
	const { successorEngine, downgradeConsent } = terms;
	const { kept, answer } = await connectAndAsk(
		socket,
		{
			id: ADMISSION_REQUEST_ID,
			type: ADMIT_HANDOFF_COMMAND,
			...(successorEngine !== undefined && {
				successor_engine: { text: successorEngine.text, ordinal: successorEngine.ordinal },
			}),
			...(downgradeConsent !== undefined && { allow_downgrade: true, downgrade_consent: downgradeConsent }),
		},
		timeoutMs,
		true,
	);
	if (kept !== undefined && isRecord(answer) && answer.admitted === true && typeof answer.admission_id === "string") {
		const admissionId = answer.admission_id;
		return {
			admitted: true,
			admission: {
				drain: async (drainTimeoutMs) => {
					const drained = await askOnSocket(
						kept,
						{ id: DRAIN_REQUEST_ID, type: DRAIN_FOR_HANDOFF_COMMAND, admission_id: admissionId },
						drainTimeoutMs,
					);
					if (isRecord(drained) && drained.draining === true) return "draining";
					return drained === undefined && kept.destroyed ? "gone" : "unconfirmed";
				},
				close: () => kept.destroy(),
			},
		};
	}
	kept?.destroy();
	const detail = isRecord(answer) && typeof answer.detail === "string" ? answer.detail : undefined;
	if (isRecord(answer) && answer.refused === "older_engine" && detail !== undefined) {
		return { admitted: false, refused: "older_engine", detail };
	}
	return {
		admitted: false,
		refused: "not_admitted",
		detail: detail ?? "the running host gave no usable answer to admit_handoff",
	};
}
