// Ticketed lifecycle deliveries must not overtake earlier provider-visible
// messages whose message_end persistence is still queued (#9257).
// The bounded model covers all message roles, two admissions, delayed
// asynchronous settlement, and the synchronous dedup set used by the flush.
type Role = "user" | "assistant" | "toolResult" | "custom";

let live: string[] = [];
let pending: string[] = [];
let persisted: string[] = [];
let persistedSet: string[] = [];
let ticketIndex = 0;
let phase = "idle";
let crashed = false;
let reconciled = false;

function same(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		if (left[index] !== right[index]) return false;
	}
	return true;
}

function writeOnce(value: string) {
	if (persistedSet.includes(value)) return;
	persistedSet.push(value);
	persisted.push(value);
}

function flushPending() {
	// Preserve provider order while retaining the ticket's synchronous
	// durability boundary: settle every earlier message_end in emission order.
	for (const value of pending) writeOnce(value);
	pending = [];
}

export function startTurn() {
	if (phase !== "idle") return;
	const roles: Role[] = ["user", "assistant", "toolResult", "custom"];
	for (const role of roles) {
		const value = `message:${role}`;
		live.push(value);
		pending.push(value);
	}
	phase = "first-ready";
}

export function consumeFirstTicket() {
	if (phase !== "first-ready" || crashed) return;
	flushPending();
	writeOnce("ticket:first");
	live.push("ticket:first");
	ticketIndex = 1;
	phase = "second-pending";
}

export function emitSecondAssistant() {
	if (phase !== "second-pending" || crashed) return;
	const value = "message:assistant:second";
	live.push(value);
	pending.push(value);
	phase = "second-ready";
}

export function consumeSecondTicket() {
	if (phase !== "second-ready" || crashed) return;
	flushPending();
	writeOnce("ticket:second");
	live.push("ticket:second");
	ticketIndex = 2;
	phase = "complete";
}

export function settleQueuedMessageEnds() {
	if (pending.length === 0 || crashed) return;
	const [value, ...rest] = pending;
	pending = rest;
	writeOnce(value);
}

// A delayed async callback may settle a message_end that was already flushed
// synchronously at a ticket boundary. The dedup set must absorb that replay.
export function settleAlreadyFlushedMessageEnd() {
	if (reconciled || crashed || persisted.length === 0) return;
	reconciled = true;
	writeOnce(persisted[0]);
}

export function crashBeforeConsume() {
	if (phase === "complete") return;
	crashed = true;
	phase = "crashed";
}

// A completed replay must exactly match provider-visible emission order.
export const providerOrderMatchesReplay = () =>
	phase !== "complete" || same(live, persisted);

// The dedup set prevents async settlement from writing a flushed message twice.
export const noDuplicateWrites = () => new Set(persisted).size === persisted.length;

// Every consumed ticket is durable and appears once, after its preceding messages.
export const consumedTicketsAreDurable = () =>
	ticketIndex < 1 || persisted.includes("ticket:first");

export const secondTicketIsDurable = () =>
	ticketIndex < 2 || persisted.includes("ticket:second");

// A crash before a boundary cannot invent a ticket delivery.
export const crashDoesNotInventDelivery = () =>
	!crashed || !persisted.includes("ticket:second") || ticketIndex >= 2;
