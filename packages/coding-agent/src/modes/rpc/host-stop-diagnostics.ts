import { APP_COMMAND } from "../../config.ts";
import type { RegistrationProblem } from "./host-daemon-state.ts";
import type { HostOutcome } from "./host-outcome.ts";
import type { ProtocolProbe } from "./host-probe.ts";

function describeProbe(probe: Exclude<ProtocolProbe, "pipe_secret_missing">): string {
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
		unregistered_child: "No registration was found, but a host child may still be running.",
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

/** One stop's observations. No observation authorizes a signal. */
export class StopDiagnostics {
	#probe: ProtocolProbe = "unknown";
	#registration?: RegistrationProblem;

	get pipeSecretMissing(): boolean {
		return this.#probe === "pipe_secret_missing";
	}

	readonly onProbe = (probe: ProtocolProbe): void => {
		this.#probe = probe;
	};

	// A listing that arrives after a missing endpoint contradicts absence.
	// It cannot repair a malformed or refused protocol reply.
	observedListing(): void {
		if (this.#probe === "absent" || this.pipeSecretMissing) this.#probe = "answered";
	}

	readonly onRegistration = (problem: RegistrationProblem): void => {
		// The pointer may be absent even though the generation scan found a record.
		if (problem === "missing" && this.#registration !== undefined) return;
		// Different generations can fail for different reasons. Don't attribute
		// the last failure to every generation of a multi-generation stop.
		this.#registration = this.#registration === undefined || this.#registration === problem ? problem : "unknown";
	};

	// An empty ledger alone says nothing about who is listening. This is an
	// acknowledgment of a no-op, never permission to signal a process.
	emptyStop() {
		const probe = this.#probe;
		const registration = this.#registration;
		if (probe === "pipe_secret_missing" && registration === "missing")
			return {
				probe: "unknown",
				registration,
				diagnosis:
					"No registered host here; nothing was stopped. The pipe could not be checked because its secret is missing.",
			};
		if (probe !== "absent") return undefined;
		if (registration === "missing")
			return { probe, registration, diagnosis: "No registered host here; nothing was stopped." };
		if (registration === "process_gone")
			return { probe, registration, diagnosis: "The registered process has exited; nothing was stopped." };
		return undefined;
	}

	explain(outcome: HostOutcome): HostOutcome {
		const { reason, detail } = outcome.payload;
		// Auth failures carry a diagnostic that may include a private key-root path.
		const refusedProof =
			reason === "auth_required" ||
			reason === "auth_failed" ||
			reason === "unsafe_key_record" ||
			reason === "host_identity_unproven";
		const probe =
			this.#probe === "pipe_secret_missing"
				? "unknown"
				: this.#probe === "unknown" && refusedProof
					? "unusable"
					: this.#probe;
		const registration = this.#registration ?? "unknown";
		const inventory = `${APP_COMMAND} host status --all`;
		const diagnosis = `${this.pipeSecretMissing ? "The pipe could not be checked because its secret is missing." : describeProbe(probe)} ${describeRegistration(registration)} Run ${inventory} to list endpoints.`;
		return {
			...outcome,
			payload: {
				...outcome.payload,
				...(refusedProof &&
					detail !== undefined && { detail: "Could not verify the endpoint. Check the RPC key root." }),
				probe,
				registration: registration === "unregistered_child" ? "missing" : registration,
				inventory,
				diagnosis,
			},
		};
	}
}
