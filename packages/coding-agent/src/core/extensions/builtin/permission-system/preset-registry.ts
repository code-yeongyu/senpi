import type { PermissionPresetName } from "./types.ts";

/**
 * The preset the permission system enforces for one session, read through `pi.getPermissionPreset()`.
 * Keyed by the session's `SessionManager` like the dispatch authorizers: each extension load
 * registers its own reader, and retiring an older load never removes a newer one.
 */
type PresetReader = () => PermissionPresetName | undefined;

const readers = new WeakMap<object, PresetReader>();

export function registerPermissionPresetReader(session: object, read: PresetReader): () => void {
	readers.set(session, read);
	return () => {
		if (readers.get(session) === read) readers.delete(session);
	};
}

/** `undefined` when no permission system runs for the session, or its setup failed. */
export function readPermissionPreset(session: object): PermissionPresetName | undefined {
	return readers.get(session)?.();
}

/**
 * Where a per-decision preset came from (omo#13119). Only `parent` is a mode this session follows: the
 * parent's own approval mode. `delegated` is the core's delegated-origin default and `fallback` is the
 * ask a child gets when it has no live parent; neither is a parent's mode, so a caller must not lower
 * their precedence under the session's own settings.
 */
export type DecisionPresetOrigin = "parent" | "delegated" | "fallback";

/** A per-decision preset the core decided, with the reason it applies. */
export interface DecisionPresetOverride {
	readonly preset: PermissionPresetName;
	readonly origin: DecisionPresetOrigin;
}

type DecisionReader = () => DecisionPresetOverride | undefined;

/**
 * The preset a gated decision must use instead of the configured one, read at EACH decision (the core's
 * delegated-default rule: `ask` for delegated-origin work on a session no client named a mode for).
 */
const decisionOverrides = new WeakMap<object, DecisionReader>();

export function registerDecisionPresetOverride(session: object, read: DecisionReader): void {
	decisionOverrides.set(session, read);
}

/** The whole decision, or `undefined` when the session's own preset applies. */
export function readDecisionPreset(session: object): DecisionPresetOverride | undefined {
	return decisionOverrides.get(session)?.();
}

export function readDecisionPresetOverride(session: object): PermissionPresetName | undefined {
	return readDecisionPreset(session)?.preset;
}

/** `parent` only for a mode this session follows; `delegated` and `fallback` are not (omo#13119). */
export function readDecisionPresetOrigin(session: object): DecisionPresetOrigin | undefined {
	return readDecisionPreset(session)?.origin;
}
