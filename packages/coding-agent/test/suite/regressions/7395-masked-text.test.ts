import { readFileSync } from "node:fs";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { expect, it, vi } from "vitest";
import { INPUT_SENDER } from "../../../src/core/client-message-identity.ts";
import { HELD_INPUT_ENTRY } from "../../../src/core/held-inputs.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

// senpi#7395
const secret = "synthetic-late-7395";
const typed = "review " + secret;
const masked = "review [secret]";
const terminal = { [INPUT_SENDER]: "terminal" } as const;

async function fixture() {
	const hooks: { start?: () => Promise<void>; replacement?: string } = {};
	let value = secret;
	const f = await createIdentityHarness({
		extensionFactories: [
			(pi) => {
				pi.registerSecretResolver({ prefix: "test://code/", resolve: async () => ({ ok: true, value }) });
				pi.on("input", ({ text }) => {
					if (text === typed) return { action: "transform", text: "expanded " + text };
				});
				pi.on("before_agent_start", () => hooks.start?.());
				pi.on("message_end", ({ message }) => {
					if (message.role === "user" && hooks.replacement)
						return { message: { ...message, content: hooks.replacement } };
				});
			},
		],
	});
	const { session, harness } = f;
	harness.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("ok")));
	const manager = session.sessionManager;
	const rpc = f.bind();
	await rpc.send({ type: "set_client_info", capabilities: ["interactive_user"] });
	const events: string[] = [];
	session.subscribe((event) => {
		if (event.type === "queue_update" || event.type === "pending_input_update") events.push(JSON.stringify(event));
	});
	const file = () => {
		const path = manager.getSessionFile();
		if (!path) throw new Error("missing transcript");
		return readFileSync(path, "utf8");
	};
	async function fill(text = secret) {
		value = text;
		const ctx = harness.getExtensionRunner().createContext();
		expect(await ctx.resolveSecretForFill?.({ ref: "test://code/1", origin: "https://example.com" })).toMatchObject({
			ok: true,
		});
	}
	return { session, manager, hooks, events, file, fill, rpc, cleanup: f.cleanup };
}

type Scenario = (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>;
const cases: Scenario[] = [
	async ({ session, hooks, fill, rpc, file }) => {
		await session.prompt("seed");
		hooks.start = fill;
		vi.spyOn(session.agent, "prompt").mockRejectedValueOnce(
			new Error(
				"Agent is already processing a prompt. Use steer() or followUp() to queue messages, or wait for completion.",
			),
		);
		expect(await rpc.send({ type: "prompt", message: typed, clientMessageId: "raced" })).toMatchObject({
			success: true,
		});
		await vi.waitFor(() => expect(session.getQueuedInputs()).toHaveLength(1));
		const admission = file()
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.find((e) => e.customType === "rpc_client_message_admission" && e.data.state === "queued");
		await session.agent.continue();
		await session.waitForIdle();
		expect(admission?.data.prepared).toMatchObject({ text: "expanded " + masked, inputText: masked });
		expect(file()).not.toContain(secret);
	},
	async ({ manager, fill, rpc, file, events }) => {
		const persist = manager.persistHeaderNow.bind(manager);
		vi.spyOn(manager, "persistHeaderNow")
			.mockImplementationOnce(persist)
			.mockImplementationOnce(async () => {
				await fill();
				return persist();
			});
		expect(await rpc.send({ type: "steer", message: typed, clientMessageId: "waiting" })).toMatchObject({
			success: true,
		});
		expect(file()).toContain('"inputText":"' + masked + '"');
		expect(file()).not.toContain(secret);
		expect(events.join("\n")).toContain("pending_input_update");
		expect(events.join("\n")).not.toContain(secret);
	},
	async ({ session, fill, rpc, file, events }) => {
		await rpc.send({ type: "steer", message: typed, clientMessageId: "edited" });
		const before = file().length;
		events.length = 0;
		await fill();
		expect(
			await rpc.send({
				type: "edit_queued_message",
				queuedId: session.getQueuedInputs()[0].queuedId,
				text: "new " + typed,
			}),
		).toMatchObject({ data: { status: "edited" } });
		expect(file().slice(before)).toContain("new " + masked);
		expect(file().slice(before)).not.toContain(secret);
		expect(events.join("\n")).toContain("new " + masked);
		expect(events.join("\n")).not.toContain(secret);
	},
	async ({ session, fill, events }) => {
		await session.steer(typed, undefined, terminal);
		await session.followUp("next " + secret, undefined, terminal);
		events.length = 0;
		await fill();
		await session.steer("more");
		const update = events.map((line) => JSON.parse(line)).find((event) => event.type === "queue_update");
		expect(update).toMatchObject({ steering: ["expanded " + masked, "more"], followUp: ["next [secret]"] });
		expect(update.ordered.map((item: { text: string }) => item.text)).toEqual([
			"expanded " + masked,
			"next [secret]",
			"more",
		]);
	},
	async ({ session, manager, hooks }) => {
		hooks.replacement = "replacement";
		await session.prompt("original", terminal);
		const entry = (await manager.getEntries()).find((e) => e.type === "message" && e.message.role === "user");
		expect(entry).toMatchObject({ inputText: "original", message: { content: "replacement" } });
		expect(entry).not.toHaveProperty("inputUnchanged");
	},
	async ({ session, manager, hooks, fill, file }) => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		hooks.start = async () => {
			started.resolve();
			await release.promise;
		};
		const noted = vi.spyOn(manager, "noteResumeInput");
		const running = session.sendCustomMessage(
			{ customType: "active", content: "start", display: true },
			{ triggerTurn: true },
		);
		await started.promise;
		session.holdAutomaticTurns();
		const resume = session.resumeSessionRequest({ message: typed, [INPUT_SENDER]: "interactive_user" });
		let before = 0;
		try {
			await vi.waitFor(() => expect(noted).toHaveBeenCalledOnce());
			before = file().length;
			await fill();
		} finally {
			release.resolve();
			await running;
			await resume;
		}
		await session.waitForIdle();
		const entry = (await manager.getEntries()).find(
			(e) => e.type === "custom_message" && e.customType === "session-resumed",
		);
		expect(entry).toMatchObject({ inputText: masked });
		expect(file().slice(before)).not.toContain(secret);
	},
	async ({ manager, session, file, fill }) => {
		manager.beginTranscriptJournal();
		session.holdInput({ inputId: "first", revision: 0, text: typed, ...terminal });
		const held = {
			inputId: "second",
			revision: 0,
			text: "expanded " + typed,
			inputText: typed,
			inputProof: "terminal",
			inputAttribution: "user",
		};
		await fill();
		manager.appendCustomEntry(HELD_INPUT_ENTRY, held);
		const journal = manager.drainTranscript().flatMap((t) => (t.kind === "append" ? [t.entry] : []));
		await manager.persistHeaderNow();
		const lines = file()
			.trim()
			.split("\n")
			.filter((line) => JSON.parse(line).customType === HELD_INPUT_ENTRY);
		expect(lines).toHaveLength(2);
		expect(lines).toEqual(journal);
		expect(JSON.parse(lines[0]).data).toMatchObject({ text: typed, inputUnchanged: true });
		expect(JSON.parse(lines[1]).data).toMatchObject({ text: "expanded " + masked, inputText: masked });
	},
	async ({ session, manager, hooks, fill }) => {
		const split = "two\nwords";
		hooks.start = () => fill(split);
		await session.prompt(split, { ...terminal, textBlocks: ["two", "words"] });
		const entry = (await manager.getEntries()).find((e) => e.type === "message" && e.message.role === "user");
		expect(entry).toMatchObject({ inputUnchanged: true, message: { content: [{ text: "[secret]" }] } });
	},
	async ({ session, manager, hooks, fill, file }) => {
		hooks.start = fill;
		hooks.replacement = "replacement " + secret;
		await session.prompt("original " + secret, terminal);
		const entry = (await manager.getEntries()).find((e) => e.type === "message" && e.message.role === "user");
		expect(entry).toMatchObject({ inputText: "original [secret]", message: { content: "replacement [secret]" } });
		expect(entry).not.toHaveProperty("inputUnchanged");
		expect(file()).not.toContain(secret);
	},
];

it.each(cases)("typed text is masked in every stored copy", async (run) => {
	const f = await fixture();
	try {
		await run(f);
	} finally {
		vi.restoreAllMocks();
		await f.cleanup();
	}
});
