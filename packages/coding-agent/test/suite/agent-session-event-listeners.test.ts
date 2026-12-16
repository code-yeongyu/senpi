import type { AgentEvent } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentSessionEvent } from "../../src/core/agent-session.ts";
import { createHarness, type Harness } from "./harness.ts";

function renamed(event: AgentSessionEvent): string | undefined {
	return event.type === "session_info_changed" ? event.name : undefined;
}

describe("AgentSession event listeners", () => {
	let harness: Harness | undefined;

	afterEach(() => {
		harness?.cleanup();
		harness = undefined;
	});

	it("delivers an emit to every listener registered when it starts, even ones an earlier listener removed", async () => {
		// given listener A that removes itself and B on its first event, then listener C
		harness = await createHarness();
		const { session } = harness;
		const seen: string[] = [];
		const stops: Array<() => void> = [];
		stops.push(
			session.subscribe((event) => {
				const name = renamed(event);
				if (name === undefined) return;
				seen.push(`A ${name}`);
				for (const stop of stops.slice(0, 2)) stop();
			}),
		);
		stops.push(
			session.subscribe((event) => {
				const name = renamed(event);
				if (name !== undefined) seen.push(`B ${name}`);
			}),
		);
		session.subscribe((event) => {
			const name = renamed(event);
			if (name !== undefined) seen.push(`C ${name}`);
		});

		// when the session emits twice
		session.setSessionName("first");
		session.setSessionName("second");

		// then the first emit reached A, B and C, and the second only C
		expect(seen).toEqual(["A first", "B first", "C first", "C second"]);
	});

	it("delivers to a listener added during an emit only from the next emit on", async () => {
		// given listener A that adds a listener on its first event, then listener B
		harness = await createHarness();
		const { session } = harness;
		const seen: string[] = [];
		let added = false;
		session.subscribe((event) => {
			const name = renamed(event);
			if (name === undefined) return;
			seen.push(`A ${name}`);
			if (added) return;
			added = true;
			session.subscribe((later) => {
				const laterName = renamed(later);
				if (laterName !== undefined) seen.push(`late ${laterName}`);
			});
		});
		session.subscribe((event) => {
			const name = renamed(event);
			if (name !== undefined) seen.push(`B ${name}`);
		});

		// when the session emits twice
		session.setSessionName("first");
		session.setSessionName("second");

		// then the added listener missed the emit it was added in and received the next one
		expect(seen).toEqual(["A first", "B first", "A second", "B second", "late second"]);
	});

	it("dispatches an emit nested in a listener to the listeners registered when the nested emit starts", async () => {
		// given listener A that adds listener C and emits again from inside the outer emit, then listener B
		harness = await createHarness();
		const { session } = harness;
		const seen: string[] = [];
		session.subscribe((event) => {
			const name = renamed(event);
			if (name === undefined) return;
			seen.push(`A ${name}`);
			if (name !== "outer") return;
			session.subscribe((nested) => {
				const nestedName = renamed(nested);
				if (nestedName !== undefined) seen.push(`C ${nestedName}`);
			});
			session.setSessionName("inner");
		});
		session.subscribe((event) => {
			const name = renamed(event);
			if (name !== undefined) seen.push(`B ${name}`);
		});

		// when the outer emit starts
		session.setSessionName("outer");

		// then the nested emit reached A, B and C before the outer emit went on to B, and C never saw the outer one
		expect(seen).toEqual(["A outer", "A inner", "B inner", "C inner", "B outer"]);
	});

	it("removes one registration of a listener subscribed twice per unsubscribe", async () => {
		// given one listener subscribed twice
		harness = await createHarness();
		const { session } = harness;
		const seen: string[] = [];
		const listener = (event: AgentSessionEvent): void => {
			const name = renamed(event);
			if (name !== undefined) seen.push(name);
		};
		const stopFirst = session.subscribe(listener);
		session.subscribe(listener);

		// when the session emits, the first registration is removed, and the session emits again
		session.setSessionName("both");
		stopFirst();
		session.setSessionName("one");

		// then the listener ran once per registration
		expect(seen).toEqual(["both", "both", "one"]);
	});

	it("publishes each streamed assistant update as a copy whose partial is the published message", async () => {
		// given a session that streams a text reply, and the agent's own update events
		harness = await createHarness();
		const produced: Extract<AgentEvent, { type: "message_update" }>[] = [];
		harness.agent.subscribe((event) => {
			if (event.type === "message_update" && event.message.role === "assistant") produced.push(event);
		});
		harness.setResponses([fauxAssistantMessage([fauxText("one two three four")])]);

		// when the reply streams
		await harness.session.prompt("go");
		await harness.session.waitForIdle();

		// then each published update has the agent event's fields in order, its partial is the published message,
		// and the agent's event is neither published itself nor changed
		const published = harness.eventsOfType("message_update").filter((update) => update.message.role === "assistant");
		const shapes = (updates: ReadonlyArray<{ readonly assistantMessageEvent: object }>) =>
			updates.map((update) => [Object.keys(update), Object.keys(update.assistantMessageEvent)]);
		expect(published.length).toBeGreaterThan(1);
		expect(shapes(published)).toEqual(shapes(produced));
		expect(
			published.filter(
				(update) =>
					!("partial" in update.assistantMessageEvent) || update.assistantMessageEvent.partial !== update.message,
			),
		).toEqual([]);
		expect(
			published.filter(
				(update, index) =>
					update === produced[index] || update.assistantMessageEvent === produced[index]?.assistantMessageEvent,
			),
		).toEqual([]);
		expect(
			produced.filter(
				(update) =>
					"partial" in update.assistantMessageEvent && update.assistantMessageEvent.partial === update.message,
			),
		).toEqual([]);
	});
});
