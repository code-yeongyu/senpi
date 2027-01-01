/**
 * The refusals `move_session` raises before it touches a session file (senpi#3676): a session this host still has
 * open, and one not sealed for the move asked. `session_open_here` names who holds the session (senpi#8900).
 */
import { realpath } from "node:fs/promises";
import { join } from "node:path";
import { loadEntriesFromFileAsync } from "../../core/session-manager.ts";
import { type MoveId, sessionOwnership } from "../../core/session-move/ownership.ts";
import { realSessionPath } from "../../core/session-move/session-lock.ts";
import type { MoveSessionPort } from "./session-move-commands.ts";
import {
	RPC_ERROR_MOVE_NOT_RELEASED,
	RPC_ERROR_SESSION_OPEN_HERE,
	type RpcMoveOpenHereData,
} from "./session-move-wire.ts";
import { FORK_SOURCE_NOT_LOCAL, within } from "./session-router-open-fork.ts";

export class MoveRefusal extends Error {
	readonly code: string;
	readonly data: RpcMoveOpenHereData | undefined;
	constructor(code: string, detail: string, data?: RpcMoveOpenHereData) {
		super(detail);
		this.name = "MoveRefusal";
		this.code = code;
		this.data = data;
	}
}

export async function refuseUnlessSealedFor(sessionFile: string, moveId: MoveId): Promise<void> {
	const ownership = sessionOwnership(await loadEntriesFromFileAsync(sessionFile));
	if (ownership.writable || ownership.state !== "moving" || ownership.moveId !== moveId)
		throw new MoveRefusal(
			RPC_ERROR_MOVE_NOT_RELEASED,
			"This session file is not sealed for this move. Release it with release_session reason move and this moveId first; that also hands back its queued input.",
		);
}

/** A fork reads only this host's own sessions, as `open_session { forkFrom }` does (senpi#7457). */
export async function refuseForkFromOutside(agentDir: string, sessionFile: string): Promise<void> {
	const root = await realpath(join(agentDir, "sessions")).catch(() => undefined);
	if (root === undefined || !within(root, sessionFile))
		throw new MoveRefusal(FORK_SOURCE_NOT_LOCAL, "The session file is outside this host's session folder.");
}

export async function refuseOpenHere(
	port: Pick<MoveSessionPort, "hostedPaths" | "holdersOf">,
	sessionFile: string,
	detail: string,
): Promise<void> {
	const hosted = await Promise.all(
		port.hostedPaths().map(async (hosted) => ({ ...hosted, real: await realSessionPath(hosted.path) })),
	);
	const here = hosted.find((entry) => entry.real === sessionFile);
	if (here !== undefined)
		throw new MoveRefusal(RPC_ERROR_SESSION_OPEN_HERE, detail, {
			holders: port.holdersOf(here.sessionId),
			sessionId: here.sessionId,
		});
}
