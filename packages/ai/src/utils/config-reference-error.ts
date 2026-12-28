export type ConfigReferenceReason =
	| "malformed"
	| "forbidden"
	| "unset"
	| "empty"
	| "missing"
	| "unreadable"
	| "oversize"
	| "invalid-utf8"
	| "non-regular"
	| "unsafe-owner"
	| "unsafe-permissions"
	| "changed";

/** Contains the declaration, never resolved credential bytes. */
export class ConfigReferenceError extends Error {
	readonly field: string;
	readonly reference: unknown;
	readonly reason: ConfigReferenceReason;

	constructor(field: string, reference: unknown, reason: ConfigReferenceReason) {
		super(`${field}: configuration reference ${reason}`);
		this.name = "ConfigReferenceError";
		this.field = field;
		this.reference = reference;
		this.reason = reason;
	}
}

/** The reason a config reference was refused with, however many errors auth resolution and failover wrapped around it. */
export function configReferenceReasonOf(error: unknown): ConfigReferenceReason | undefined {
	const seen = new Set<unknown>();
	let current = error;
	while (current instanceof Error && !seen.has(current)) {
		if (current instanceof ConfigReferenceError) return current.reason;
		seen.add(current);
		current = current.cause;
	}
	return undefined;
}
