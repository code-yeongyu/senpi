import { APP_COMMAND } from "../../config.ts";
import type { RegistrationProblem } from "./host-daemon-state.ts";
import type { HostOutcome } from "./host-outcome.ts";
import type { ProtocolProbe } from "./host-probe.ts";

function describeProbe(probe: ProtocolProbe): string {
	const messages = {
		absent: "The endpoint was absent.",
		unreachable: "The connection failed.",
		no_reply: "The endpoint accepted a connection but did not answer in time.",
		unusable: "The endpoint replied without usable host information.",
		answered: "The endpoint answered.",
		unknown: "The endpoint status is unknown.",
	};
	return messages[probe];
}

function describeRegistration(problem: RegistrationProblem): string {
	const messages = {
		missing: "No registration was found.",
		unreadable: "The registration could not be read.",
		mismatch: "The registration names another endpoint.",
		start_missing: "The registration has no process start time.",
		start_unreadable: "The process start time could not be verified.",
		process_gone: "The registered process has exited.",
		identity_changed: "The process start identity does not match the registration.",
		unknown: "The registration status is unknown.",
	};
	return messages[problem];
}

/** One stop's observations. Never used to choose a target or authorize a signal. */
export class StopDiagnostics {
	#probe: ProtocolProbe = "unknown";
	#registration?: RegistrationProblem;

	readonly onProbe = (probe: ProtocolProbe): void => {
		this.#probe = probe;
	};

	readonly onRegistration = (problem: RegistrationProblem): void => {
		// Different generations can fail for different reasons. Don't attribute
		// the last failure to every generation of a multi-generation stop.
		this.#registration = this.#registration === undefined || this.#registration === problem ? problem : "unknown";
	};

	explain(outcome: HostOutcome): HostOutcome {
		const { reason, detail } = outcome.payload;
		// Auth failures carry a diagnostic that may include a private key-root path.
		const refusedProof =
			reason === "auth_required" ||
			reason === "auth_failed" ||
			reason === "unsafe_key_record" ||
			reason === "host_identity_unproven";
		const probe = this.#probe === "unknown" && refusedProof ? "unusable" : this.#probe;
		const registration = this.#registration ?? "unknown";
		const inventory = `${APP_COMMAND} host status --all`;
		const diagnosis = `${describeProbe(probe)} ${describeRegistration(registration)} Run ${inventory} to list endpoints.`;
		return {
			...outcome,
			payload: {
				...outcome.payload,
				...(refusedProof &&
					detail !== undefined && { detail: "Could not verify the endpoint. Check the RPC key root." }),
				probe,
				registration,
				inventory,
				diagnosis,
			},
		};
	}
}
