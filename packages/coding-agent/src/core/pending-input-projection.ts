import type { PendingInput, PendingInputFailure, PendingInputMode, SupersededVersion } from "./pending-input-types.ts";

export type PendingInputState = "queued" | "edited" | "sending" | "delivered" | "removed" | "failed";

export type PendingInputAction = "edit" | "remove" | "copy" | "retry" | "check_delivery";

export type PendingInputStatusCode =
	| "queued_follow_up"
	| "queued_steer"
	| "edited"
	| "sending"
	| "delivered"
	| "applied"
	| "removed"
	| "failed"
	| "delivery_unconfirmed";

export interface PendingInputProjection {
	readonly clientMessageId: string;
	readonly state: PendingInputState;
	readonly text: string;
	readonly requestedMode: PendingInputMode;
	readonly revision: number;
	readonly statusCode: PendingInputStatusCode;
	readonly statusText: string;
	readonly actions: readonly PendingInputAction[];
	/** True while the input still waits; surfaces draw the pending outline only then. */
	readonly pendingDecoration: boolean;
	readonly failure?: PendingInputFailure;
	readonly supersededVersions: readonly SupersededVersion[];
}

/** What every surface renders for one input; the actions offered are decided here, never by a client. */
export function projectPendingInput(input: PendingInput): PendingInputProjection {
	const base = {
		clientMessageId: input.clientMessageId,
		text: input.text,
		requestedMode: input.requestedMode,
		revision: input.revision,
		supersededVersions: input.superseded,
	};
	switch (input.phase) {
		case "queued": {
			const queued = queuedStatus(input.requestedMode);
			return input.hasEdits
				? {
						...base,
						state: "edited",
						statusCode: "edited",
						statusText: `Edited - ${queued.text}`,
						actions: ["edit", "remove", "copy"],
						pendingDecoration: true,
					}
				: {
						...base,
						state: "queued",
						statusCode: queued.code,
						statusText: queued.text,
						actions: ["edit", "remove", "copy"],
						pendingDecoration: true,
					};
		}
		case "sending":
			return {
				...base,
				state: "sending",
				statusCode: "sending",
				statusText: "Sending",
				actions: ["copy"],
				pendingDecoration: true,
			};
		case "delivered":
			return input.deliveredBy === "handled"
				? {
						...base,
						state: "delivered",
						statusCode: "applied",
						statusText: "Applied",
						actions: [],
						pendingDecoration: false,
					}
				: {
						...base,
						state: "delivered",
						statusCode: "delivered",
						statusText: "",
						actions: [],
						pendingDecoration: false,
					};
		case "removed":
			return {
				...base,
				state: "removed",
				statusCode: "removed",
				statusText: "Removed",
				actions: ["copy"],
				pendingDecoration: false,
			};
		case "failed":
			return failedProjection(base, input.failure);
	}
}

const DELIVERY_ID_PREFIX = "delivery:";

/** A message another session sent that waits in this session's queue; the delivery ledger owns it, not the journal. */
export interface QueuedDelivery {
	readonly deliveryId: string;
	readonly text: string;
	readonly mode: PendingInputMode;
}

export function isDeliveryProjection(input: PendingInputProjection): boolean {
	return input.clientMessageId.startsWith(DELIVERY_ID_PREFIX);
}

/** A delivery stays its sender's, so a surface can copy it but never edit or remove it. */
export function projectDelivery(
	{ deliveryId, text, mode }: QueuedDelivery,
	state: "queued" | "delivered" | "removed",
): PendingInputProjection {
	const queued = queuedStatus(mode);
	const status = {
		queued: { statusCode: queued.code, statusText: queued.text },
		delivered: { statusCode: "delivered", statusText: "" },
		removed: { statusCode: "removed", statusText: "Removed" },
	} as const;
	return {
		clientMessageId: `${DELIVERY_ID_PREFIX}${deliveryId}`,
		text,
		requestedMode: mode,
		revision: 1,
		supersededVersions: [],
		state,
		...status[state],
		actions: state === "delivered" ? [] : ["copy"],
		pendingDecoration: state === "queued",
	};
}

function queuedStatus(mode: PendingInputMode): { readonly code: PendingInputStatusCode; readonly text: string } {
	return mode === "steer"
		? { code: "queued_steer", text: "Steering - reaches the agent at its next step" }
		: { code: "queued_follow_up", text: "Queued - sent after this turn" };
}

function failedProjection(
	base: Pick<PendingInputProjection, "clientMessageId" | "text" | "requestedMode" | "revision" | "supersededVersions">,
	failure: PendingInputFailure | undefined,
): PendingInputProjection {
	if (failure === undefined || failure.delivery === "uncertain") {
		return {
			...base,
			state: "failed",
			statusCode: "delivery_unconfirmed",
			statusText: "Delivery could not be confirmed",
			actions: ["check_delivery", "copy"],
			pendingDecoration: true,
			...(failure === undefined ? {} : { failure }),
		};
	}
	return {
		...base,
		state: "failed",
		statusCode: "failed",
		statusText: `Failed: ${failure.reason}`,
		actions: ["retry", "remove", "copy"],
		pendingDecoration: true,
		failure,
	};
}
