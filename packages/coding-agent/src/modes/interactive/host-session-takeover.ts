import { resolveMovedPath } from "../../core/extensions/builtin/moved-path-guard/resolve.ts";
import {
	describeSessionHolders,
	foreignSessionHolders,
	sessionIdFromFile,
} from "../../core/foreign-session-holders.ts";
import { AttachClient, AttachRequestTimeoutError, RequestRefusedError } from "./attach-client.ts";

export const HOST_TAKEBACK_CANCEL = "Cancel";
export const HOST_TAKEBACK_CHOICE = "End it there and resume here";
export const HOST_TAKEBACK_BUSY_CHOICE = "End it there and resume here (stops the running turn)";

const CONNECT_DEADLINE_MS = 5_000;
const PROBE_DEADLINE_MS = 5_000;
const RELEASE_DEADLINE_MS = 45_000;
const HOLDER_GONE_DEADLINE_MS = 10_000;
const HOLDER_POLL_MS = 100;

export interface HostTakebackOptions {
	readonly connectDeadlineMs?: number;
	readonly probeDeadlineMs?: number;
	readonly releaseDeadlineMs?: number;
	readonly holderGoneDeadlineMs?: number;
	readonly holderPollMs?: number;
}

export interface HostTakebackTarget {
	readonly socket: string;
	readonly sessionHandle: string;
	readonly durableSessionId: string;
	readonly sessionFile: string;
	readonly isStreaming: boolean;
}

export type HostSessionProbe =
	| { readonly kind: "verified"; readonly target: HostTakebackTarget; readonly attachCommand: string }
	| { readonly kind: "unavailable"; readonly reason: string };

/** `droppedUserMessages`: what the interrupt took out of the queue. A refused release hands it back too. */
export type HostSessionRelease = { readonly droppedUserMessages: readonly string[] } & (
	| { readonly kind: "released" }
	| { readonly kind: "failed"; readonly reason: string }
);

function shellQuote(value: string): string {
	return /^[A-Za-z0-9_./:@%+=,-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

export function hostAttachCommand(socket: string, durableSessionId: string): string {
	return `senpi --attach ${shellQuote(socket)} --session ${shellQuote(durableSessionId)}`;
}

function withConnectDeadline(client: AttachClient, socket: string, deadlineMs: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const expired = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => {
			client.close();
			reject(new Error(`connecting to the host timed out after ${deadlineMs} ms`));
		}, deadlineMs);
	});
	return Promise.race([client.connect(socket), expired]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}

function describeHostError(error: unknown): string {
	if (error instanceof AttachRequestTimeoutError) return "the host did not answer in time";
	const raw = error instanceof Error ? error.message : String(error);
	const known: Readonly<Record<string, string>> = {
		turn_active: "the session is busy",
		session_busy: "the session is busy",
		attached: "another client is still attached",
		unknown_session: "the host no longer has this session",
		session_closing: "the session is already closing on the host",
		session_mismatch: "the host's session changed",
		host_draining: "the host is shutting down",
		release_unsupported: "the host cannot hand this session over",
		session_not_attached: "the host refused the attachment",
		invalid_release_reason: "the host refused the release reason",
		invalid_session_id: "the host refused the session id",
		release_failed: "the host could not end the session",
	};
	const described = known[raw];
	if (described !== undefined) return described;
	if (/timeout|not acknowledged|timed out/i.test(raw)) return "the host did not answer in time";
	if (/disconnected|closed|destroyed|ended/i.test(raw)) return "the host connection dropped";
	return raw.length > 0 ? raw : "the host request failed";
}

export async function probeHostSession(
	socket: string,
	sessionFile: string,
	options: HostTakebackOptions = {},
): Promise<HostSessionProbe> {
	const resolvedFile = resolveMovedPath(sessionFile);
	const durableId = await sessionIdFromFile(resolvedFile);
	if (durableId === undefined) return { kind: "unavailable", reason: "the session file has no session id" };
	const client = new AttachClient(
		() => {},
		() => {},
	);
	const probeDeadlineMs = options.probeDeadlineMs ?? PROBE_DEADLINE_MS;
	try {
		await withConnectDeadline(client, socket, options.connectDeadlineMs ?? CONNECT_DEADLINE_MS);
		const listing = await client.request({ type: "list_sessions", observe: true }, { deadlineMs: probeDeadlineMs });
		if (listing.command !== "list_sessions")
			return { kind: "unavailable", reason: "the host returned an unexpected session listing" };
		const paths = new Set([sessionFile, resolvedFile]);
		const rows = listing.data.sessions.filter(
			(row) =>
				row.status === "open" &&
				(row.durableSessionId === durableId || (row.sessionPath !== undefined && paths.has(row.sessionPath))),
		);
		const [row] = rows;
		if (row === undefined) return { kind: "unavailable", reason: "the host does not list this session as live" };
		if (rows.length > 1)
			return { kind: "unavailable", reason: "the host lists more than one live session for this file" };
		const state = await client.request(
			{ type: "get_state", sessionId: row.sessionId, observe: true },
			{ deadlineMs: probeDeadlineMs },
		);
		if (state.command !== "get_state")
			return { kind: "unavailable", reason: "the host returned an unexpected session state" };
		if (state.data.sessionId !== durableId)
			return { kind: "unavailable", reason: "the host session has a different session id" };
		if (state.data.sessionFile !== undefined && resolveMovedPath(state.data.sessionFile) !== resolvedFile)
			return { kind: "unavailable", reason: "the host session has a different session file" };
		return {
			kind: "verified",
			target: {
				socket,
				sessionHandle: row.sessionId,
				durableSessionId: durableId,
				sessionFile: resolvedFile,
				isStreaming: state.data.isStreaming,
			},
			attachCommand: hostAttachCommand(socket, durableId),
		};
	} catch (error: unknown) {
		return { kind: "unavailable", reason: describeHostError(error) };
	} finally {
		client.close();
	}
}

function failed(reason: string, droppedUserMessages: readonly string[] = []): HostSessionRelease {
	return { kind: "failed", reason, droppedUserMessages };
}

function refusedReleaseMessages(error: unknown): string[] {
	if (!(error instanceof RequestRefusedError)) return [];
	const data = error.data as { readonly dropped?: { readonly user_messages?: unknown } } | null | undefined;
	const messages = data?.dropped?.user_messages;
	return Array.isArray(messages) ? messages.filter((message) => typeof message === "string") : [];
}

export async function endHostSessionOnHost(
	target: HostTakebackTarget,
	options: HostTakebackOptions = {},
): Promise<HostSessionRelease> {
	const client = new AttachClient(
		() => {},
		() => {},
	);
	const probeDeadlineMs = options.probeDeadlineMs ?? PROBE_DEADLINE_MS;
	try {
		await withConnectDeadline(client, target.socket, options.connectDeadlineMs ?? CONNECT_DEADLINE_MS);
		const attached = await client.request(
			{
				type: "attach_session",
				sessionId: target.sessionHandle,
				durableSessionId: target.durableSessionId,
			},
			{ deadlineMs: probeDeadlineMs },
		);
		if (attached.command !== "attach_session") return failed("the host returned an unexpected attachment answer");
		const released = await client.request(
			{
				type: "release_session",
				sessionId: attached.data.sessionId,
				reason: "takeover",
				interrupt: true,
				force: true,
				expectSessionId: target.durableSessionId,
			},
			{ deadlineMs: options.releaseDeadlineMs ?? RELEASE_DEADLINE_MS },
		);
		if (released.command !== "release_session" || released.data.released !== true)
			return failed("the host did not release the session");
		return { kind: "released", droppedUserMessages: [...released.data.dropped.user_messages] };
	} catch (error: unknown) {
		return failed(describeHostError(error), refusedReleaseMessages(error));
	} finally {
		client.close();
	}
}

export interface HostHoldersGone {
	readonly gone: boolean;
	readonly remaining: string;
}

export async function waitForHostHoldersGone(
	sessionFile: string,
	options: HostTakebackOptions = {},
): Promise<HostHoldersGone> {
	const deadline = Date.now() + (options.holderGoneDeadlineMs ?? HOLDER_GONE_DEADLINE_MS);
	const pollMs = options.holderPollMs ?? HOLDER_POLL_MS;
	for (;;) {
		const holders = await foreignSessionHolders(sessionFile);
		if (holders.length === 0) return { gone: true, remaining: "" };
		if (Date.now() >= deadline) return { gone: false, remaining: describeSessionHolders(holders) };
		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}
}
