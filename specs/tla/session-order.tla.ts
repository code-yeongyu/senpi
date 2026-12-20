// Ticketed lifecycle deliveries must not overtake earlier provider-visible
// messages whose message_end persistence is still queued (#9257).
let live: string[] = [];
let pending: string[] = [];
let persisted: string[] = [];
let phase = "idle";
let consumed = false;
let crashed = false;

function same(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		if (left[index] !== right[index]) return false;
	}
	return true;
}

export function admitEnvironment() {
	if (phase !== "idle") return;
	live.push("environment");
	pending.push("environment");
	phase = "ticket-ready";
}

export function consumeTicket() {
	if (phase !== "ticket-ready" || consumed || crashed) return;
	// Preserve provider order while retaining the ticket's synchronous
	// durability boundary: settle earlier message_end work first.
	persisted.push(...pending);
	pending = [];
	persisted.push("ticket");
	live.push("ticket");
	consumed = true;
	phase = "complete";
}

export function crashBeforeConsume() {
	if (phase !== "ticket-ready" || consumed) return;
	crashed = true;
	phase = "crashed";
}

export const providerOrderMatchesReplay = () =>
	phase !== "complete" || same(live, persisted);

export const consumedTicketIsDurable = () => !consumed || persisted.includes("ticket");

export const crashDoesNotInventDelivery = () =>
	!crashed || !consumed || persisted.includes("ticket") === false;
