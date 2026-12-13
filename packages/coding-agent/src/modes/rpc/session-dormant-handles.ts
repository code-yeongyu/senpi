/**
 * The handles this generation gave the parked sessions it lists (senpi#7609). A parked session's row names a handle
 * reserved from the registry, and the open that loads it uses that handle, so the session a client listed keeps the
 * handle it was listed under. The handle stays bound to the path for the whole open, which awaits before the session
 * shows in the registry: a listing in between names the same handle, never a second one. A handle serves one open:
 * once that open ends, loaded or refused, the binding is gone and the handle is never handed out again, so a later
 * listing of a session still parked reserves a new one.
 */
import { RpcSessionRegistryError } from "./session-registry-types.ts";
import { canonicalSessionPath } from "./session-path-key.ts";
import { outsideThisMachine } from "./session-path-on-this-machine.ts";
import type { RouterContext } from "./session-router-context.ts";

interface Bound {
	readonly handle: string;
	/** Opening and removing a park are mutually exclusive. */
	state: "listed" | "opening" | "closing";
}

interface DormantHandles {
	readonly byPath: Map<string, Bound>;
	readonly byHandle: Map<string, string>;
}

const books = new WeakMap<RouterContext, DormantHandles>();

function book(host: RouterContext): DormantHandles {
	let handles = books.get(host);
	if (handles === undefined) {
		handles = { byPath: new Map(), byHandle: new Map() };
		books.set(host, handles);
	}
	return handles;
}

const key = (sessionPath: string): string => canonicalSessionPath(sessionPath, outsideThisMachine);

function reserve(host: RouterContext, path: string): Bound | undefined {
	const handle = host.registry.reserveHandle?.();
	if (handle === undefined) return undefined;
	const bound: Bound = { handle, state: "listed" };
	const handles = book(host);
	handles.byPath.set(path, bound);
	handles.byHandle.set(handle, path);
	return bound;
}

/** The handle a dormant row of `sessionPath` is listed under, the one an open in flight loads it under included. */
export function dormantHandle(host: RouterContext, sessionPath: string): string | undefined {
	const path = key(sessionPath);
	return (book(host).byPath.get(path) ?? reserve(host, path))?.handle;
}

export function dormantPathOf(host: RouterContext, handle: string): string | undefined {
	return book(host).byHandle.get(handle);
}

/**
 * Runs the registry open of `sessionPath` under the predecessor route's handle, else under the path's dormant handle:
 * the listed one, or one bound now so a listing during the open names it. No dormant handle when the path is loaded
 * (the open attaches under the loaded session's own handle, or the registry refuses it) or another open of the path
 * holds the binding.
 */
export async function openUnderDormantHandle<T>(
	host: RouterContext,
	sessionPath: string | undefined,
	routed: string | undefined,
	openSession: (handle: string | undefined) => Promise<T>,
): Promise<T> {
	if (routed !== undefined || sessionPath === undefined) return openSession(routed);
	const path = key(sessionPath);
	if (host.registry.list().some((row) => row.sessionPath !== undefined && key(row.sessionPath) === path))
		return openSession(undefined);
	const handles = book(host);
	const bound = handles.byPath.get(path) ?? reserve(host, path);
	if (bound?.state === "closing") throw new RpcSessionRegistryError("session_closing");
	if (bound === undefined || bound.state === "opening") return openSession(undefined);
	bound.state = "opening";
	try {
		return await openSession(bound.handle);
	} finally {
		forget(handles, path, bound);
	}
}

function forget(handles: DormantHandles, path: string, bound: Bound): void {
	if (handles.byPath.get(path) === bound) handles.byPath.delete(path);
	handles.byHandle.delete(bound.handle);
}

export function dormantClosing(host: RouterContext, path: string): boolean {
	return book(host).byPath.get(path)?.state === "closing";
}

/** Reserve this listing against a concurrent open or second close. Only a completed close consumes the handle. */
export function claimDormantClose(
	host: RouterContext,
	path: string,
	handle: string,
): ((cleared: boolean) => void) | undefined {
	const handles = book(host);
	const bound = handles.byPath.get(path);
	if (bound?.handle !== handle || bound.state !== "listed") return undefined;
	bound.state = "closing";
	return (cleared) => {
		if (cleared) forget(handles, path, bound);
		else bound.state = "listed";
	};
}
