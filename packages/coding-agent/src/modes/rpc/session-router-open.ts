import { stat } from "node:fs/promises";
import { describeRetirementFailure, RetirementFault } from "../../core/session-retirement.ts";
import { RETRY_ROUTED_OPEN } from "./predecessor-routes.ts";
import { compactUpdatesEnabled } from "../../core/engine-socket-flag.ts";
import { startOpenTimer } from "../../core/open-timing.ts";
import { compactOpen, type OpenAcceptance } from "./compact-open-admission.ts";
import { CompactAdmissionError } from "./compact-admission-error.ts";
import { runAdmissionProducer } from "./compact-admission-producer.ts";

import type { HandoverParkedEntry } from "./host-handover-parked.ts";
import { openUnderDormantHandle } from "./session-dormant-handles.ts";

import type { RpcCommand, RpcResponse } from "./rpc-types.ts";

import { sessionHeldCheck } from "./session-held.ts";
import type { OpenRpcSession } from "./session-registry.ts";
import { releaseOwnedSession, releaseOwnerAttachment } from "./session-router-attachments.ts";
import { assertStillOpen, bindOpenedSession } from "./session-router-open-binding.ts";
import type { RouterContext } from "./session-router-context.ts";
import { code, detail, error } from "./session-router-errors.ts";
import { openSessionFolder } from "./open-session-folder.ts";
import { forkForOpen } from "./session-router-open-fork.ts";
import { invalidSpawnedBy, validatedOpenProfile } from "./session-router-open-profile.ts";
import { holdOpenConnection, type OpenReplyAs, ownOpen, publishOpen, replyOpen } from "./session-router-open-result.ts";
import { rollBackOpen, survivesFailedOpen } from "./session-router-open-rollback.ts";
import { type OpenTurn, takeOpenTurn } from "./session-router-open-turn.ts";
import { sweepDrain } from "./session-router-occupancy.ts";
import { withParkedChoices } from "./session-router-parked-choices.ts";
import { syncRetainedRecord } from "./session-router-residency.ts";
import { declareTelemetry } from "./session-router-telemetry.ts";
import { liveToolMediaScope, toolMediaPersister } from "./tool-media-store.ts";
import { RpcSessionRegistryError } from "./session-registry-types.ts";

export function openWithBarrier(
	host: RouterContext,
	command: Extract<RpcCommand, { type: "open_session" }>,
	replyAs?: OpenReplyAs,
): Promise<RpcResponse | undefined> {
	if (compactUpdatesEnabled() && command.admissionId !== undefined)
		return compactOpen(host, command, (accept, signal) =>
			openPhysicalWithBarrier(host, command, accept, signal, replyAs),
		);
	return openPhysicalWithBarrier(host, command, undefined, undefined, replyAs);
}

function openPhysicalWithBarrier(
	host: RouterContext,
	command: Extract<RpcCommand, { type: "open_session" }>,
	accept?: OpenAcceptance,
	signal?: AbortSignal,
	replyAs?: OpenReplyAs,
): Promise<RpcResponse | undefined> {
	const owner = host.writer.currentConnection();
	const explicitReopen = replyAs === undefined && command.reopenRetired === true;
	if (owner === undefined) return open(host, command, undefined, { replyAs, explicitReopen });
	// Every open already accepted anywhere on this host, not just on this connection: the
	// in-process runtime serves them on ONE loop, so the wait this caller faces is the total.
	let inFlight = 0;
	for (const pending of host.opensByConnection.values()) inFlight += pending.size;
	const releaseBarrier = holdOpenConnection(host, owner);
	// Before the open reaches the loop: a client that later hits its deadline can then say
	// where it was queued instead of reporting a bare timeout (senpi#1844).
	if (command.id !== undefined)
		host.writer.sendOpenQueued(owner, {
			type: "queued",
			for_request: command.id,
			position: inFlight + 1,
			in_flight: inFlight,
		});
	const start = () => open(host, command, owner, { replyAs, explicitReopen, accept, signal });
	// A late open's physical session is released by its admission (the accept/rollback path, 4272-admission-
	// abandonment), so the late response itself owns nothing to release here.
	const opened = signal === undefined ? start() : runAdmissionProducer(signal, start, async () => {});
	return opened.finally(releaseBarrier);
}

export async function open(
	host: RouterContext,
	requested: Extract<RpcCommand, { type: "open_session" }>,
	owner?: string,
	options?: {
		readonly reply?: boolean;
		readonly explicitReopen?: boolean;
		readonly accept?: OpenAcceptance;
		readonly signal?: AbortSignal;
		readonly defaults?: boolean;
		readonly contextOverlay?: HandoverParkedEntry["contextOverlay"];
		/** The reply is another command's answer: see `OpenReplyAs`. */
		readonly replyAs?: OpenReplyAs;
		/** An invisible speculative open, published only when its ledger hands it to a caller. */
		readonly park?: (opened: OpenRpcSession) => void;
		/** The connection that owns an owned parked session and supplies its binding capabilities. */
		readonly parkOwner?: string;
		/** Whether this park opted into owner events (true only for `ownerEvents: true`). */
		readonly parkOwned?: boolean;
		/** Whether the parking connection has already fenced this park before the open finished. */
		readonly parkReleased?: () => boolean;
		/** A successor's reopen of a session that was live on its predecessor; never set from the wire. */
		readonly continued?: boolean;
		/** No connection asked for this open: it counts no attachment (the successor's restore). */
		readonly unattached?: boolean;
		/** How long this open waits for its turn, when not for as long as for any load of its session. */
		readonly turnWaitMs?: number;
		/** When this open first waited for a routed session to change generations (senpi#7098). */
		readonly routedSince?: number;
	},
): Promise<RpcResponse | undefined> {
	const chosen = options?.defaults === false ? requested : await withParkedChoices(host, requested);
	const asked = validatedOpenProfile(host, chosen, options);
	if ("type" in asked) return asked;
	// A conditional drain admits nothing more (senpi#6819), a fork included: refused before any fork file is written.
	if (host.conditionalDrain) return error(chosen.id, "open_session", "host_draining");
	// A fork (omo#13031) is written before the open and then opened by its file; a refused fork opens nothing.
	const forked = await forkForOpen(host, chosen);
	if (forked !== undefined && "type" in forked) return forked;
	const command = forked?.command ?? chosen;
	const validated = forked === undefined ? asked : validatedOpenProfile(host, command, options);
	if ("type" in validated) {
		await forked?.discard();
		return validated;
	}
	// An ordinary drain still routes opens to the next generation (senpi#7098).
	host.opensInFlight++;
	let opened: OpenRpcSession | undefined;
	let attachedOwner: string | undefined;
	let turn: OpenTurn | undefined;
	const timer = startOpenTimer(`host-open:${command.id ?? "-"}`);
	const assertSessionNotHeld = sessionHeldCheck(
		(observedStarts) => host.registry.holderPids?.(observedStarts) ?? Promise.resolve([]),
	);
	try {
		// An open that names no folder resumes a session file where its header says, not where this host runs
		// (senpi#6427). Inside the try: a file it cannot read refuses the open, and that refusal is this open's answer.
		const profile = {
			...validated,
			cwd: await openSessionFolder(command, validated.cwd),
			...(options?.continued === true ? { continued: true as const } : {}),
		};
		// A folder that exists but is a file (or a socket) is refused, typed, before anything is opened or created. A missing
		// folder, or one this host cannot stat, keeps today's answer from the registry.
		if ((await stat(profile.cwd).catch(() => undefined))?.isDirectory() === false)
			return error(command.id, "open_session", "session_cwd_not_directory", { cwd: profile.cwd });
		await assertSessionNotHeld(command.sessionPath);
		timer.mark("held_check");
		options?.signal?.throwIfAborted();
		if (invalidSpawnedBy(command)) return error(command.id, "open_session", "invalid_spawned_by");
		turn = await takeOpenTurn(host, command, {
			explicitReopen: options?.explicitReopen,
			signal: options?.signal,
			waitMs: options?.turnWaitMs,
		});
		const ancestry = command.spawnedBy;
		const routed = host.routes.handleFor(command.sessionPath);
		opened = await openUnderDormantHandle(host, command.sessionPath, routed, (routedHandle) =>
			host.registry.openSession(
				ancestry ? { ...profile, spawnedBy: ancestry } : profile,
				// Host lifecycle policy, deliberately outside the immutable launch profile.
				{
					routedHandle,
					admittedSessionId: turn?.id,
					retainOnDisconnect: command.retain_on_disconnect === true,
					attachOnly: command.expectedHostInstance !== undefined,
					...(options?.park ? { speculative: true } : {}),
					// The successor's restore has no requesting connection to own an attachment (senpi#7020).
					...(options?.unattached === true ? { unattached: true } : {}),
				},
			),
		);
		timer.mark("registry_open");
		const openedSession = opened;
		const entry = host.registry.getForCommand(openedSession.sessionId, "open_session");
		if (!opened.attached) host.unannouncedOpens.add(entry);
		options?.signal?.throwIfAborted();
		if (host.writer.isSessionSealed(openedSession.sessionId)) {
			// Lost output cannot be replayed. Undo only this attachment; keep the runtime and
			// seal intact until an explicit unload safely parks it for a fresh open by path.
			if (options?.unattached !== true) await releaseOwnedSession(host, openedSession.sessionId);
			opened = undefined;
			return error(command.id, "open_session", "session_output_overflow", {
				sessionId: openedSession.sessionId,
				sessionPath: openedSession.sessionPath,
				action: "unload_and_reopen",
			});
		}
		if (!opened.attached && options?.contextOverlay !== undefined) entry.contextOverlay = options.contextOverlay;
		if (options?.park && options.parkOwned === true) entry.parkOwned = true;
		if (options?.park && options.parkOwner !== undefined) entry.parkOwner = options.parkOwner;
		if (options?.park && options.parkReleased?.() === true) entry.parkClosed = true;
		const state = entry.worker?.snapshot?.state;
		await turn?.check(entry.runtime?.session.sessionId ?? state?.sessionId ?? entry.durableSessionId);
		// The runtime has now published its own lease. Recheck before attaching or replying,
		// so an opener racing the initial lookup is rolled back rather than admitted.
		await assertSessionNotHeld(
			entry.runtime?.session.sessionFile ?? state?.sessionFile ?? entry.sessionPath,
			entry.runtime?.session.sessionId ?? state?.sessionId ?? entry.durableSessionId,
		);
		timer.mark("held_recheck");
		host.writer.setSessionKind(openedSession.sessionId, entry.kind);
		host.writer.setSessionMedia(
			openedSession.sessionId,
			toolMediaPersister(() => liveToolMediaScope(entry)),
		);
		// The lane is bootstrapped before admission (R3.C1.1); the fanout knows it before the opener's attach freezes a cut,
		// so a lane-owned session's baseline is never read from the replay store (RULING-52).
		const lane = entry.acceptance ?? entry.worker?.acceptance;
		if (lane) host.writer.registerAcceptance(openedSession.sessionId, lane);
		if (options?.accept) await options.accept(openedSession);
		ownOpen(host, openedSession, owner, options?.accept !== undefined);
		attachedOwner = owner;
		const telemetryKind = openedSession.attached ? "attach" : "answer";
		const telemetry = await declareTelemetry(
			host,
			openedSession.sessionId,
			owner,
			command.telemetry?.consent,
			telemetryKind,
		);
		if (telemetry !== "confirmed") throw new RpcSessionRegistryError("telemetry_update_unconfirmed");
		const bindingOwner = options?.park ? options.parkOwner : owner;
		const bind = () => bindOpenedSession(host, openedSession, entry, bindingOwner, timer);
		// A worker's session can be joined only once its binding is ready: its open keeps the turn until then.
		if (entry.worker !== undefined) await bind();
		await turn?.consume();
		// Begun before the turn ends, so an open or attach that joins finds this binding.
		const bound = bind();
		bound.catch(() => {});
		await turn?.release();
		await bound;
		options?.signal?.throwIfAborted();
		if (options?.park) {
			if (options.parkReleased?.()) throw new RpcSessionRegistryError("session_closing");
			options.park(openedSession);
			return undefined;
		}
		await host.writer.status.prepareOpen(openedSession.sessionId, entry.cwd);
		options?.signal?.throwIfAborted();
		assertStillOpen(entry);
		publishOpen(host, openedSession, entry);
		host.routes.adopt(openedSession.sessionId);
		if (
			!options?.accept &&
			!host.draining &&
			owner !== undefined &&
			host.releasedConnections.has(owner) &&
			// Released already when the client left after this open had attached it; a second release would be another client's.
			host.sessionsByConnection.get(owner)?.has(openedSession.sessionId) === true
		) {
			releaseOwnerAttachment(host, owner, openedSession.sessionId);
			await releaseOwnedSession(host, openedSession.sessionId);
		}
		// After the open SUCCEEDS (MEDIUM-A): a failed open keeps any record entry, so a later start
		// still reopens that session.
		await syncRetainedRecord(host, openedSession.sessionId, command.sessionPath);
		if (options?.accept) {
			return undefined;
		}
		timer.mark("reply");
		replyOpen(
			host,
			opened,
			entry,
			options?.replyAs?.command ?? command,
			options?.reply !== false,
			options?.replyAs?.data,
		);
		return undefined;
	} catch (cause) {
		const failed = opened && {
			opened,
			attachedOwner,
			unattached: options?.unattached === true,
			unannounced: options?.park !== undefined || options?.signal?.aborted === true,
		};
		const reopened = failed !== undefined && !failed.opened.attached && survivesFailedOpen(host, failed);
		// Its failure keeps neither the session nor a fork file: the caller still gets the open's own refusal.
		await turn?.rollback(reopened).catch((failure: unknown) => {
			process.stderr.write(
				`senpi rpc failed open kept no retirement: ${describeRetirementFailure(failure).hostLog}\n`,
			);
		});
		turn = undefined;
		if (failed) await rollBackOpen(host, failed);
		// A fork that could not be opened leaves no file behind: the caller gets the refusal, never an orphan copy.
		await forked?.discard();
		if (cause instanceof CompactAdmissionError) throw cause;
		if (cause instanceof RetirementFault) return error(command.id, command.type, cause.code, cause.detail);
		if (
			!opened &&
			owner &&
			command.expectedHostInstance &&
			!host.draining &&
			!options?.accept &&
			code(cause) === "session_not_held" &&
			!owner.startsWith("generation-route-")
		) {
			const attached = await host.routes.attachPath(command, owner);
			if (attached) return attached;
		}
		if (
			!opened &&
			owner &&
			!host.draining &&
			!options?.park &&
			!options?.accept &&
			code(cause) === "session_path_in_use"
		) {
			const routed = await host.routes.open(command, owner, detail(cause));
			if (routed === RETRY_ROUTED_OPEN && host.writer.hasConnection(owner) && !host.draining) {
				// The handover between generations is bounded like a close: past the grace window the caller gets the
				// retryable refusal instead of an open that never answers.
				const routedSince = options?.routedSince ?? Date.now();
				if (Date.now() - routedSince <= host.registry.closeGraceMs)
					return open(host, command, owner, { ...options, routedSince });
				return error(command.id, "open_session", code(cause), detail(cause));
			}
			if (routed === RETRY_ROUTED_OPEN) return error(command.id, command.type, "host_draining");
			if (routed) return routed;
		}
		return error(command.id, "open_session", code(cause), detail(cause));
	} finally {
		host.opensInFlight--;
		await turn?.release();
		if (host.draining) void sweepDrain(host);
	}
}
