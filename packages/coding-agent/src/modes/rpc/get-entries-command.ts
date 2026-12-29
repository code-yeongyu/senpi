/**
 * The one `get_entries` answer: a host connection and a terminal control endpoint both read history through it, so
 * the range rules (`since`, `before`), the forward (`limit`) and backward (`tail`, senpi#4267) pages and the byte
 * budget (senpi#3534) are the same on every surface. Only the requested page is held (senpi#3968), and it is read from
 * the end of the range it lies at (senpi#9978), so its cost is the page and not the session.
 */
import type { AgentSession } from "../../core/agent-session.ts";
import type { SessionEntry } from "../../core/session-manager.ts";
import { describeUsageLimitEntry } from "../../core/retry-fallback/usage-limit.ts";
import {
	currentResponseByteBudget,
	endEntryWalk,
	entryPageBounds,
	ForwardEntryPage,
	holdEntryWalk,
	NewestFirstEntryPage,
	TailEntryPageWindow,
} from "./get-entries-page.ts";
import {
	RPC_ERROR_ENTRY_NOT_FOUND,
	RPC_ERROR_INVALID_ARGUMENT,
	RPC_ERROR_RESPONSE_TOO_LARGE,
	type RpcCommand,
	type RpcResponse,
} from "./rpc-types.ts";

type GetEntries = Extract<RpcCommand, { type: "get_entries" }>;

function refuse(id: string | undefined, message: string, errorCode: string): RpcResponse {
	return { id, type: "response", command: "get_entries", success: false, error: message, errorCode };
}

type Projected = ReturnType<typeof describeUsageLimitEntry>;

/** What a request pages with: refused bounds still walk, so a missing `since`/`before` is refused first, as always. */
type Pager =
	| { readonly kind: "invalid"; readonly message: string }
	| { readonly kind: "forward"; readonly paged: boolean; readonly page: ForwardEntryPage<SessionEntry, Projected> }
	| {
			readonly kind: "tail";
			readonly paged: boolean;
			readonly page: TailEntryPageWindow<SessionEntry, Projected> | NewestFirstEntryPage<SessionEntry, Projected>;
	  };

/** `newestFirst`: the entries are offered from the end of the range, so a tail page stops the walk once it is full. */
function pagerFor(command: GetEntries, newestFirst: boolean): Pager {
	const bounds = entryPageBounds(command);
	if (!bounds.ok) return { kind: "invalid", message: bounds.message };
	return bounds.tail === undefined
		? { kind: "forward", paged: bounds.paged, page: new ForwardEntryPage(describeUsageLimitEntry, bounds) }
		: {
				kind: "tail",
				paged: bounds.paged,
				page: newestFirst
					? new NewestFirstEntryPage(describeUsageLimitEntry, bounds)
					: new TailEntryPageWindow(describeUsageLimitEntry, bounds),
			};
}

/** What a read of the range found: the filled pager, the id that names no entry, and the range's outermost entries. */
interface RangeRead {
	readonly pager: Pager;
	readonly missing?: string;
	readonly first?: string;
	readonly last?: string;
	/** Whether the read went through the whole history, whose view a client that walks pages asks for again. */
	readonly whole: boolean;
}

/** The page read from the end of the range it lies at (senpi#9978); undefined when only a whole walk can answer. */
async function readRange(session: AgentSession, command: GetEntries): Promise<RangeRead | undefined> {
	const { before, since } = command;
	const pager = pagerFor(command, true);
	const from = pager.kind === "tail" ? "newest" : "oldest";
	let first: string | undefined;
	let last: string | undefined;
	const walk = await session.sessionManager.walkHistory({ from, since, before }, (entry) => {
		if (from === "newest") last ??= entry.id;
		else first ??= entry.id;
		return pager.kind !== "invalid" && pager.page.add(entry);
	});
	if (walk.kind === "unavailable") return undefined;
	return { pager, first, last, whole: false, ...(walk.kind === "missing" ? { missing: walk.id } : {}) };
}

/** The page of a history that can only be read from its start. */
async function readWhole(session: AgentSession, command: GetEntries): Promise<RangeRead> {
	const { before, since } = command;
	const pager = pagerFor(command, false);
	let sinceSeen = since === undefined;
	let beforeSeen = false;
	let first: string | undefined;
	let last: string | undefined;
	for await (const entry of session.sessionManager.entries()) {
		if (before !== undefined && entry.id === before) beforeSeen = true;
		else if (sinceSeen && !beforeSeen) {
			first ??= entry.id;
			last = entry.id;
			if (pager.kind !== "invalid") pager.page.add(entry);
		}
		if (since !== undefined && entry.id === since) sinceSeen = true;
		// A forward page is final once one more entry of the range was seen; a tail page needs the range's end.
		const rangeDone = beforeSeen || (pager.kind === "forward" ? pager.page.settled : pager.kind === "invalid");
		if (rangeDone && sinceSeen && (before === undefined || beforeSeen)) break;
	}
	const missing = before !== undefined && !beforeSeen ? before : sinceSeen ? undefined : since;
	return { pager, first, last, whole: true, ...(missing === undefined ? {} : { missing }) };
}

export async function answerGetEntries(session: AgentSession, command: GetEntries): Promise<RpcResponse> {
	const { id } = command;
	// The leaf is sampled before the walk: the walk answers the history as of the call, so an entry appended
	// while the page streams is in no page of this read, and a leaf read after the walk would name that entry and
	// point outside `data.entries`. Sampled first, the leaf is the one the snapshot contains, which single-threaded
	// JavaScript makes atomic with the snapshot itself.
	const leafId = session.sessionManager.getLeafId();
	// The range is the entries after `since` and before `before`, in append order; both must name an entry.
	const { pager, missing, first, last, whole } =
		(await readRange(session, command)) ?? (await readWhole(session, command));
	if (missing !== undefined) return refuse(id, `Entry not found: ${missing}`, RPC_ERROR_ENTRY_NOT_FOUND);
	if (pager.kind === "invalid") return refuse(id, pager.message, RPC_ERROR_INVALID_ARGUMENT);
	const bounds = pager;
	const backward = pager.kind === "tail";
	const page = pager.page.result();
	// A client walking pages asks again at once; holding the view until the last page spares each page a
	// full re-read of the file. The hold expires on its own, so a walk the client abandons on an idle
	// session does not pin the whole history; any other answer lets the view go now.
	if (!whole) {
		// Nothing is held: the next page is read from its own place.
	} else if (bounds.paged && page.hasMore) holdEntryWalk(session, () => session.releaseFullHistoryView());
	else {
		endEntryWalk(session);
		session.releaseFullHistoryView();
	}
	const budget = currentResponseByteBudget();
	if (page.firstEntryBytes > budget) {
		const entryId = backward ? last : first;
		return refuse(
			id,
			`Entry ${entryId ?? ""} alone is larger than one answer can carry (${budget} bytes), so it cannot be sent over RPC.`,
			RPC_ERROR_RESPONSE_TOO_LARGE,
		);
	}
	if (!bounds.paged && page.hasMore) {
		return refuse(
			id,
			`The session history is larger than one answer can carry (${budget} bytes). Read it in pages: pass limit or maxBytes, then since: nextSince until hasMore is false.`,
			RPC_ERROR_RESPONSE_TOO_LARGE,
		);
	}
	return {
		id,
		type: "response",
		command: "get_entries",
		success: true,
		data: {
			entries: page.entries,
			leafId,
			...(bounds.paged ? { hasMore: page.hasMore } : {}),
			...("nextSince" in page && page.nextSince !== undefined ? { nextSince: page.nextSince } : {}),
			...("nextBefore" in page && page.nextBefore !== undefined ? { next_before: page.nextBefore } : {}),
		},
	};
}
