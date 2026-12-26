import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { IncomingMessage } from "node:http";
import { withTimeout } from "../../../.agents/skills/senpi-qa/scripts/lib/with-timeout.mjs";
import { BenchError } from "../errors.ts";
import { property } from "../json.ts";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { compose, openLongSession, shows } from "../steps.ts";

const REQUEST_START = "http.server.request.start";
const REQUEST_LIMIT_MS = 20_000;
const SUMMARY = "Everything so far was about numbered items.";
/** What only the request for a summary of the seeded history holds. */
const MARKS = ["question 1: explain item 1", "ONLY the <summary>...</summary> block"] as const;
const KEYS = "abcdefghijklmnopqrstuvwxyz";
const turns = [{ text: `<summary>${SUMMARY}</summary>` }];

/** Dates the request for the summary. The driver's own log leaves it out, because it offers the model no tools. */
class SummaryRequest implements Disposable {
	readonly #received = Promise.withResolvers<number>();
	receivedAt: number | undefined;

	constructor() {
		subscribe(REQUEST_START, this.#observe);
	}

	arrived(): Promise<number> {
		return withTimeout(this.#received.promise, "the request for a summary", REQUEST_LIMIT_MS);
	}

	[Symbol.dispose](): void {
		unsubscribe(REQUEST_START, this.#observe);
	}

	readonly #observe = (event: unknown): void => {
		const request = property(event, "request");
		if (!(request instanceof IncomingMessage)) return;
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.once("end", () => {
			const at = performance.now();
			const body = Buffer.concat(chunks).toString();
			if (!MARKS.every((mark) => body.includes(mark))) return;
			this.receivedAt = at;
			this.#received.resolve(at);
		});
	};
}

async function untilRequest(sample: Sample): Promise<Measurement> {
	const omo = await openLongSession(sample);
	await compose(omo, "/compact");
	using summary = new SummaryRequest();
	const from = omo.mark();
	const sentAt = omo.type("\r");
	const measured = omo.measure(from, [(await summary.arrived()) - sentAt]);
	await omo.waitFor("the finished compaction", shows("compacted from"));
	return measured;
}

/** Types one character after another, each once the last one shows, until the request for the summary is out. */
async function whileTyping(sample: Sample): Promise<Measurement> {
	const omo = await openLongSession(sample);
	await compose(omo, "/compact");
	using summary = new SummaryRequest();
	const from = omo.mark();
	const sentAt = omo.type("\r");
	// Written together with Enter, the first key would reach omo as part of one pasted piece.
	await omo.composerShows("");
	const waits: number[] = [];
	let firstShownAt: number | undefined;
	for (let typed = ""; summary.receivedAt === undefined;) {
		const key = KEYS.charAt(typed.length % KEYS.length);
		typed += key;
		const typedAt = omo.type(key);
		const shownAt = await omo.composerShows(typed);
		firstShownAt ??= shownAt;
		waits.push(shownAt - typedAt);
	}
	if (firstShownAt === undefined) throw new BenchError("the request for a summary was out before any key was typed");
	const measured = omo.measure(from, [firstShownAt - sentAt], { longestKeyMs: [Math.max(...waits)] });
	await omo.waitFor("the finished compaction", shows("compacted from"));
	return measured;
}

export const path: PathDefinition = {
	id: "compaction",
	rank: 11,
	ranked: "Compaction",
	action:
		"Run /compact in a session of 2,000 messages. until-request: Enter byte written until the fake server has received the request for the summary. while-typing: Enter byte written until the first character typed after it shows (wallMs), and the longest any character typed until that request waited to show (longestKeyMs)",
	async run(session) {
		await session.sample({ variant: "until-request", turns }, untilRequest);
		await session.sample({ variant: "while-typing", turns }, whileTyping);
	},
};
