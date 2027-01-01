/**
 * The replacement a multi-session entry routes `switchSession` through: serialized on the entry's lifecycle mutex. The
 * entry keeps its one runtime object, which takes over the replacement's session, services and folder itself. A
 * replacement that waits behind this one waits in that object's turn, so it acts on the session installed here
 * (senpi#9686).
 */
import { assertSessionPersistable } from "../../core/session-persistence.ts";
import { adoptRuntimePersona } from "./session-entry-persona.ts";
import { type RpcSessionEntry, RpcSessionRegistryError, type SessionRuntime } from "./session-registry-types.ts";

export function createEntrySwitchSession(
	entry: RpcSessionEntry,
	syncRuntimeMetadata: () => void,
	reserveTarget: (sessionPath: string) => Promise<() => void>,
): SessionRuntime["switchSession"] {
	return (sessionPath, options) => {
		// Not queued: the replacement that has its turn may be waiting for the extension handler this call came from.
		if (entry.runtime?.isReplacing(options?.startedBy)) return Promise.resolve({ cancelled: true });
		const operation = entry.lifecycleMutex.then(async () => {
			if (entry.state !== "open" || !entry.runtime) {
				throw new RpcSessionRegistryError("unknown_session");
			}
			const runtime = entry.runtime;
			const cwd = runtime.cwd;
			// An unpersisted session can switch onto no file at all: that refusal stands before whose the file is.
			assertSessionPersistable(runtime.launchProfile, "switch to a session file");
			const giveBack = await reserveTarget(sessionPath);
			let result: Awaited<ReturnType<SessionRuntime["switchSession"]>>;
			try {
				result = await runtime.switchSession(sessionPath, options);
			} finally {
				giveBack();
			}
			if (result.cancelled) return result;
			adoptRuntimePersona(entry, runtime.launchProfile?.persona);
			if (runtime.cwd !== cwd) syncRuntimeMetadata();
			return result;
		});
		entry.lifecycleMutex = operation.then(
			() => undefined,
			() => undefined,
		);
		return operation;
	};
}
