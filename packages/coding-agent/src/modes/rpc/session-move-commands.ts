/**
 * `move_session`: the RPC face of the engine's session move (senpi#3676). Each op is one call into
 * `core/session-move/`; this file only parses the request, picks this host's folders (the move ledger, the kept
 * outgoing bundles and the session folder for a working directory) and maps refusals to wire codes.
 */
import { join } from "node:path";
import { readRepositoryIdentity } from "../../core/repository-identity.ts";
import { SessionHeldError } from "../../core/session-hold-errors.ts";
import {
	getDefaultSessionDir,
	getDefaultSessionDirPath,
	loadEntriesFromFileAsync,
} from "../../core/session-manager.ts";
import { copySessionAs } from "../../core/session-move/copy.ts";
import { exportSessionForMoveAndRead } from "../../core/session-move/export.ts";
import { discardOldForks, discardSessionFork, exportSessionForkAndRead } from "../../core/session-move/fork-export.ts";
import { sealedOutgoingStateDir } from "../../core/session-move/extension-state.ts";
import { finishMove } from "../../core/session-move/finish.ts";
import { readSessionRepositoryIdentity } from "../../core/session-move/identity.ts";
import type { MoveManifest } from "../../core/session-move/bundle.ts";
import { readInlineBundle } from "../../core/session-move/inline-bundle.ts";
import { MoveLedger, type MoveRecord } from "../../core/session-move/move-ledger.ts";
import { headerSessionId, heldByMove, type MoveId, sessionOwnership } from "../../core/session-move/ownership.ts";
import { prepareMove } from "../../core/session-move/prepare.ts";
import { revokeImportedMove } from "../../core/session-move/revoke.ts";
import { orderedRealPath } from "../../core/session-move/session-lock.ts";
import { normalizePath, resolvePath } from "../../utils/paths.ts";
import type { RpcResponse } from "./rpc-types.ts";
import { landedWhenFenced, statusAnswer, statusFile, wireAnswer } from "./session-move-landed.ts";
import { MoveRefusal, refuseForkFromOutside, refuseOpenHere, refuseUnlessSealedFor } from "./session-move-refusals.ts";
import {
	MOVE_INLINE_MAX_FILES,
	RPC_ERROR_INVALID_MOVE_REQUEST,
	RPC_ERROR_MOVE_FAILED,
	RPC_ERROR_NOT_A_SESSION_FILE,
	type RpcMoveInlineFile,
	type RpcMoveLanded,
	type RpcMoveRecord,
	type RpcMoveSessionCommand,
	type RpcMoveOpenHereData,
	type RpcMoveSessionData,
} from "./session-move-wire.ts";
import { importMoved, type MoveImportPort, openLanded, sessionDirRefusal } from "./session-move-import.ts";
import { type MoveRequest, parseMoveRequest } from "./session-move-request.ts";

export interface MoveSessionPort extends MoveImportPort {
	/** The sessions this host has open: each one's file and registry id. */
	hostedPaths(): readonly { readonly path: string; readonly sessionId: string }[];
	/**
	 * Who holds the hosted session `sessionId` open (senpi#8900): attachments of the asking client (`self`) and of
	 * anyone else (`other`). A `session_open_here` carries them, so a caller can tell its own leftover hold from a live
	 * session someone else uses. Counts only: no connection or client is named.
	 */
	holdersOf(sessionId: string): { readonly self: number; readonly other: number };
}

/** The core steps `moveSession` drives; a test hands in a wrapper to act between the handler's checks (senpi#6615). */
export interface MoveSessionSteps {
	readonly exportSessionForMoveAndRead: typeof exportSessionForMoveAndRead;
}

const CORE_STEPS: MoveSessionSteps = { exportSessionForMoveAndRead };

/**
 * Where a `prepare` that names its session would land (senpi#6471): the session folder is picked exactly as the
 * import of that move picks it, so both steps look at the same file. It is only named here, never created: a `prepare`
 * reads, and the import makes the folder when the session lands.
 */
function prepareLanding(parsed: Extract<MoveRequest, { op: "prepare" }>, agentDir: string) {
	if (parsed.session === undefined || parsed.cwd === undefined) return undefined;
	return {
		sessionId: parsed.session.id,
		sessionFileName: parsed.session.fileName,
		sessionDir:
			parsed.sessionDir === undefined
				? getDefaultSessionDirPath(resolvePath(parsed.cwd), agentDir)
				: normalizePath(parsed.sessionDir),
		sessionsRoot: join(agentDir, "sessions"),
	};
}

/** Refusal codes the move core throws (`error.code`), passed through to the wire as they are. */
const CORE_CODES: ReadonlySet<string> = new Set([
	"move_fenced",
	"move_bundle_invalid",
	"move_repository_mismatch",
	"workspace_missing",
	"move_target_occupied",
	"move_mismatch",
	"move_already_moved",
	"session_moved_away",
	"invalid_move_request",
]);

/** Core error codes whose wire name differs. */
const RENAMED_CODES: Readonly<Record<string, string>> = { ESESSIONHELD: "session_held" };

/** The `session_held` detail for an export when every holder is this host's own process: its runtime has not finished stopping. */
export const HELD_HERE_STILL_STOPPING =
	"This session has not finished stopping on this host, so the export was not made. Send the same request again in a moment.";

/** The same refusal for the other ops that take the move lock (`finish`, `revoke`): no export was asked for, and the lock refusal changed nothing. */
export const HELD_HERE_STILL_STOPPING_NOTHING_CHANGED =
	"This session has not finished stopping on this host, so nothing was changed. Send the same request again in a moment.";

/** A `SessionHeldError` whose holders are all this process tells the truth instead of naming "another process" (senpi#6593). */
function refusalDetail(cause: unknown, op: MoveRequest["op"]): string {
	if (
		cause instanceof SessionHeldError &&
		cause.holders.length > 0 &&
		cause.holders.every(({ pid }) => pid === process.pid)
	)
		return op === "export" ? HELD_HERE_STILL_STOPPING : HELD_HERE_STILL_STOPPING_NOTHING_CHANGED;
	return cause instanceof Error ? cause.message : String(cause);
}

const wireRecord = (record: MoveRecord): RpcMoveRecord =>
	record.state === "ready" ? { state: "ready", expires_at: record.expiresAt } : wireAnswer(record);

export async function moveSession(
	port: MoveSessionPort,
	command: RpcMoveSessionCommand,
	steps: MoveSessionSteps = CORE_STEPS,
): Promise<RpcResponse | undefined> {
	const raw: Record<string, unknown> = { ...command };
	const parsed = parseMoveRequest(raw);
	if (typeof parsed === "string") return refusal(command.id, RPC_ERROR_INVALID_MOVE_REQUEST, parsed);
	const root = join(port.agentDir, "session-moves");
	const ledger = new MoveLedger(join(root, "ledger"));
	try {
		if (parsed.op === "import" || parsed.op === "prepare") {
			const notAFolder = await sessionDirRefusal(parsed.sessionDir);
			if (notAFolder !== undefined) return refusal(command.id, RPC_ERROR_INVALID_MOVE_REQUEST, notAFolder);
		}
		if (parsed.op !== "import") return answer(command.id, await run(parsed, port, ledger, root, steps));
		const landed = await importMoved(parsed, port, ledger, root);
		const open = command.op === "import" ? command.open : undefined;
		if (open === undefined) return answer(command.id, landed);
		const open_error = await openLanded(port, command.id, open, parsed.cwd, landed);
		return open_error === undefined ? undefined : answer(command.id, { ...landed, open_error });
	} catch (cause) {
		if (cause instanceof MoveRefusal) return refusal(command.id, cause.code, cause.message, cause.data);
		const code = typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
		const detail = refusalDetail(cause, parsed.op);
		return refusal(
			command.id,
			typeof code === "string"
				? (RENAMED_CODES[code] ?? (CORE_CODES.has(code) ? code : RPC_ERROR_MOVE_FAILED))
				: RPC_ERROR_MOVE_FAILED,
			detail,
			await landedWhenFenced(ledger, cause),
		);
	}
}

/** Before each fork, and when a host starts: a sender that never hears of its forks again doesn't keep them. */
export function dropOldForks(agentDir: string): Promise<void> {
	const root = join(agentDir, "session-moves");
	return discardOldForks(join(root, "outgoing"), join(root, "forks"));
}

async function run(
	parsed: Exclude<MoveRequest, { op: "import" }>,
	port: MoveSessionPort,
	ledger: MoveLedger,
	root: string,
	steps: MoveSessionSteps,
): Promise<RpcMoveSessionData | { readonly refuse: string; readonly detail: string }> {
	const outgoing = (moveId: MoveId) => join(root, "outgoing", moveId);
	const recordsDir = join(root, "forks");
	switch (parsed.op) {
		case "prepare":
			return wireRecord(
				await prepareMove({
					ledger,
					moveId: parsed.moveId,
					cwd: parsed.cwd,
					repository: parsed.repository,
					landing: prepareLanding(parsed, port.agentDir),
				}),
			);
		case "identity": {
			// The folder form reads what the import reads; the session form reads only this host's own session files.
			const repository =
				"cwd" in parsed
					? await readRepositoryIdentity(resolvePath(parsed.cwd))
					: await readSessionRepositoryIdentity(join(port.agentDir, "sessions"), parsed.sessionPath);
			// The answer is the wire shape: a plain copy, never the core object.
			return repository === undefined
				? {}
				: { repository: { ...repository, rootCommits: [...repository.rootCommits] } };
		}
		case "cancel":
			return wireRecord(await ledger.decline(parsed.moveId, "cancelled"));
		case "status":
			return statusAnswer(ledger, parsed.moveId, statusFile(parsed.named, port.agentDir));
		case "export": {
			const sessionFile = await orderedRealPath(parsed.sessionPath);
			const bundleDir = outgoing(parsed.moveId);
			const { forkSessionId, inlineMaxBytes } = parsed;
			const readInline = async (written: string) =>
				inlineMaxBytes === undefined
					? undefined
					: readInlineBundle(written, { maxBytes: inlineMaxBytes, maxFiles: MOVE_INLINE_MAX_FILES });
			if (forkSessionId !== undefined) {
				await refuseForkFromOutside(port.agentDir, sessionFile);
				await dropOldForks(port.agentDir);
				const fork = { sessionFile, moveId: parsed.moveId, forkSessionId, bundleDir, recordsDir };
				const { manifest, read: inline } = await exportSessionForkAndRead(fork, readInline);
				return exportedAnswer(manifest, bundleDir, inline);
			}
			const { manifest, read: inline } = await steps.exportSessionForMoveAndRead(
				{
					sessionFile,
					moveId: parsed.moveId,
					target: parsed.target,
					droppedUserMessages: parsed.dropped,
					bundleDir,
					extensionStateDir: () => sealedOutgoingStateDir(sessionFile, parsed.moveId),
					guard: async () => {
						await refuseOpenHere(
							port,
							sessionFile,
							"This session is open on this host. Release it with release_session reason move and this moveId first.",
						);
						await refuseUnlessSealedFor(sessionFile, parsed.moveId);
					},
					// Again inside the cross-process lock: a finish from another generation may have reclaimed it meanwhile.
					lockedGuard: () => refuseUnlessSealedFor(sessionFile, parsed.moveId),
				},
				readInline,
			);
			return exportedAnswer(manifest, bundleDir, inline);
		}
		case "finish": {
			const sessionFile = await orderedRealPath(parsed.sessionPath);
			const { moveId, answer, forkSessionId } = parsed;
			const bundleDir = outgoing(moveId);
			let heldThisMove = false;
			if (forkSessionId === undefined) {
				const guard = () =>
					refuseOpenHere(
						port,
						sessionFile,
						"This session is open on this host, so its runtime would not see the move end. Close it here, then finish the move.",
					);
				({ heldThisMove } = await finishMove({ sessionFile, bundleDir, moveId, answer, guard }));
			} else if (answer.state !== "receiving") {
				// A fork never held the original: only its bundle ends, and not while the receiver may still read it.
				await discardSessionFork({ moveId, forkSessionId, bundleDir, recordsDir });
			}
			const ownership = await ownershipOf(sessionFile);
			return ownership.ownership === "writable" ? { ...ownership, held_this_move: heldThisMove } : ownership;
		}
		case "ownership": {
			// The sender's read-only question (senpi#6484): no lock, no write, no record, and the bundle is never read.
			const sessionFile = await orderedRealPath(parsed.sessionPath);
			const entries = await loadEntriesFromFileAsync(sessionFile);
			// A missing file reads as no entries, and no entries read as writable: a stale path must not look taken back.
			if (headerSessionId(entries) === undefined)
				throw new MoveRefusal(
					RPC_ERROR_NOT_A_SESSION_FILE,
					"There is no session file at that path: the file is missing or has no session header.",
				);
			const ownership = sessionOwnership(entries);
			return {
				ownership: ownership.writable ? "writable" : ownership.state,
				sealed_for_move: !ownership.writable && ownership.state === "moving" && ownership.moveId === parsed.moveId,
				held_this_move: heldByMove(entries, parsed.moveId),
			} as const;
		}
		case "revoke": {
			const sessionFile = await orderedRealPath(parsed.sessionPath);
			await revokeImportedMove({
				sessionFile,
				moveId: parsed.moveId,
				ledger,
				guard: () =>
					refuseOpenHere(
						port,
						sessionFile,
						"This session is open on this host, so its runtime would not see the revoke. Close it here, then revoke the move.",
					),
			});
			return ownershipOf(sessionFile);
		}
		case "copy":
			return copySessionAs({
				sourceFile: await orderedRealPath(parsed.sessionPath),
				sessionId: parsed.sessionId,
				sessionDir: (cwd) =>
					parsed.sessionDir === undefined
						? getDefaultSessionDir(cwd, port.agentDir)
						: normalizePath(parsed.sessionDir),
			});
	}
}

function exportedAnswer(
	manifest: MoveManifest,
	bundleDir: string,
	inline: RpcMoveInlineFile[] | undefined,
): RpcMoveSessionData {
	return {
		move_id: manifest.moveId,
		session_id: manifest.sessionId,
		bundle_dir: bundleDir,
		files: 1 + manifest.sidecars.length,
		...(inline === undefined ? {} : { inline_files: inline }),
	};
}

async function ownershipOf(sessionFile: string): Promise<{ readonly ownership: "writable" | "moving" | "moved" }> {
	const ownership = sessionOwnership(await loadEntriesFromFileAsync(sessionFile));
	return { ownership: ownership.writable ? "writable" : ownership.state };
}

function answer(id: string | undefined, data: Awaited<ReturnType<typeof run>>): RpcResponse {
	if ("refuse" in data) return refusal(id, data.refuse, data.detail);
	return { id, type: "response", command: "move_session", success: true, data };
}

function refusal(
	id: string | undefined,
	code: string,
	detail: string,
	landed?: (RpcMoveLanded & { revoked?: true }) | RpcMoveOpenHereData,
): RpcResponse {
	return {
		id,
		type: "response",
		command: "move_session",
		success: false,
		error: code,
		errorCode: code,
		errorData: { detail, ...landed },
	};
}
