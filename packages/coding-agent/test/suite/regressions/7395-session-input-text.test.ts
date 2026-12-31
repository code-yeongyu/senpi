import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { INPUT_SENDER } from "../../../src/core/client-message-identity.ts";
import { estimateProjectedContextTokens } from "../../../src/core/compaction/index.ts";
import { convertToLlm } from "../../../src/core/messages.ts";
import { SessionPendingInputJournal } from "../../../src/core/pending-input-journal.ts";
import { tuiInputId } from "../../../src/core/pending-input-session.ts";
import { REPOSITORY_IDENTITY_ENTRY_TYPE } from "../../../src/core/repository-identity.ts";
import { buildSessionProjection, type SessionEntry, SessionManager } from "../../../src/core/session-manager.ts";
import { copySessionAs } from "../../../src/core/session-move/copy.ts";
import { exportSessionForMove } from "../../../src/core/session-move/export.ts";
import { importMovedSession } from "../../../src/core/session-move/import.ts";
import { MoveLedger } from "../../../src/core/session-move/move-ledger.ts";
import { createSyntheticSourceInfo } from "../../../src/core/source-info.ts";
import { rpcCommandPayloadError } from "../../../src/modes/rpc/rpc-input-validation.ts";
import { isSessionEntry } from "../../../src/modes/rpc/session-entry-schema.ts";
import { getMessageText, type HarnessOptions } from "../harness.ts";
import { WIRE_TARGETS, wireItemsFor } from "../helpers/provider-wire-items.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";
import { MOVE, REPO } from "../session-move-fixture.ts";
import { createSkillResourceLoader } from "./308-skill-composition-support.ts";

const fixtures: Awaited<ReturnType<typeof createIdentityHarness>>[] = [];
afterEach(async () => {
	for (const fixture of fixtures.splice(0)) await fixture.cleanup();
});

async function setup(options: HarnessOptions = {}) {
	const fixture = await createIdentityHarness(options);
	fixtures.push(fixture);
	fixture.harness.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("ok")));
	return fixture;
}

function users(entries: SessionEntry[]) {
	return entries.filter((entry) => entry.type === "message").filter((entry) => entry.message.role === "user");
}

// senpi#7395: a memory reader must be able to separate a person's words from injected instructions.
describe("original session input", () => {
	it.each(["prompt", "queued", "reopened"])("records the text before expansion on %s delivery", async (path) => {
		const seen: unknown[] = [];
		const fixture = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("input", ({ text }) => {
						if (text === "append") return { action: "transform", text: text + " instructions" };
					});
					pi.on("message_end", ({ message }) => {
						if (message.role === "user") seen.push(message);
					});
				},
				(pi) => {
					pi.on("input", ({ text }) => {
						if (text === "replace") return { action: "transform", text: "replacement" };
					});
				},
			],
		});
		const loader = fixture.session.resourceLoader;
		loader.getSkills = createSkillResourceLoader(fixture.harness.tempDir, [
			{ name: "review", body: "skill body" },
		]).resourceLoader.getSkills;
		const filePath = join(fixture.harness.tempDir, "greet.md");
		loader.getPrompts = () => ({
			prompts: [
				{
					name: "greet",
					description: "",
					content: "Hello $1",
					filePath,
					sourceInfo: createSyntheticSourceInfo(filePath, { source: "test" }),
				},
			],
			diagnostics: [],
		});
		const rpc = fixture.bind();
		await rpc.send({ type: "set_client_info", capabilities: ["interactive_user"] });
		const live: SessionEntry[] = [];
		const observe = () =>
			fixture.session.subscribe((event) => {
				if (event.type === "entry_appended") live.push(event.entry);
			});
		observe();
		const cases = [
			["append", "append instructions"],
			["replace", "replacement"],
			["/greet Sam", "Hello Sam"],
			["/skill:review now", expect.stringContaining("skill body")],
			["  untouched\n", "  untouched\n"],
		] as const;
		for (const [i, [message]] of cases.entries()) {
			const type = path === "prompt" ? "prompt" : i < 2 ? "steer" : "follow_up";
			expect(
				await rpc.send({ type, message, clientMessageId: String(i), inputText: "forged", inputUnchanged: true }),
			).toMatchObject({ success: true });
			await Promise.all(rpc.handler.pendingPrompts());
			await fixture.session.waitForIdle();
		}
		if (path === "reopened") {
			const next = await fixture.reopen();
			observe();
			await next.send({ type: "get_state" });
		}
		if (path !== "prompt") await fixture.session.prompt("drain", { source: "rpc" });
		await fixture.session.waitForIdle();
		const entries = users(live).filter((e) => e.inputAttribution === "user");
		expect(entries.map((e) => getMessageText(e.message))).toEqual(cases.map(([, delivered]) => delivered));
		for (const [i, entry] of entries.entries()) {
			const [typed, delivered] = cases[i];
			expect(entry).toMatchObject(typed === delivered ? { inputUnchanged: true } : { inputText: typed });
			expect(entry).not.toHaveProperty(typed === delivered ? "inputText" : "inputUnchanged");
		}
		const reopened = await fixture.openSettled();
		expect(users(await reopened.sessionManager.getEntries())).toEqual(users(live));
		expect(seen.length).toBeGreaterThanOrEqual(cases.length);
		for (const message of seen) {
			expect(message).not.toHaveProperty("inputText");
			expect(message).not.toHaveProperty("inputUnchanged");
			expect(message).not.toHaveProperty("inputProof");
			expect(Object.getOwnPropertySymbols(message)).not.toContain(INPUT_SENDER);
		}
	});

	it("hands the original of a transformed prompt to the successor session", async () => {
		const fixture = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("input", ({ text }) => {
						if (text === "late") return { action: "transform", text: "delivered later" };
					});
				},
			],
		});
		const rpc = fixture.bind();
		await rpc.send({ type: "set_client_info", capabilities: ["interactive_user"] });
		fixture.session.holdAutomaticTurns();
		expect(await rpc.send({ type: "prompt", message: "late", clientMessageId: "handover" })).toMatchObject({
			success: true,
		});
		await Promise.all(rpc.handler.pendingPrompts());
		expect(users(await fixture.session.sessionManager.getEntries())).toHaveLength(0);
		const next = await fixture.reopen();
		await next.send({ type: "get_state" });
		await fixture.session.prompt("continue", { source: "rpc" });
		await fixture.session.waitForIdle();
		const entries = users(await fixture.session.sessionManager.getEntries());
		expect(entries.filter((e) => getMessageText(e.message) === "delivered later")).toMatchObject([
			{ inputText: "late" },
		]);
	});

	it("keeps a paused run's single input across restart and leaves a combined resume unattributed", async () => {
		const fixture = await setup();
		const parent = { parentSessionId: "p", parentPauseSeq: 1 };
		await fixture.session.prompt("work");
		const paused = await fixture.session.pauseForRun({ ...parent, runRef: { kind: "dag", id: "r1" } });
		if (!("childSeq" in paused)) throw new Error("pause refused");
		await fixture.session.prompt("guidance", { [INPUT_SENDER]: "terminal" });
		await fixture.reopen();
		const session = fixture.session;
		const live: SessionEntry[] = [];
		session.subscribe((event) => {
			if (event.type === "entry_appended") live.push(event.entry);
		});
		expect(session.pausedHeldInputCount).toBe(1);
		expect(await session.resumeForRun({ ...parent, childSeqCutoff: paused.childSeq })).toMatchObject({
			released: true,
		});
		await session.resumeSettled();
		await session.waitForIdle();
		await session.stop();
		for (const text of ["first", "second"])
			session.holdInput({ [INPUT_SENDER]: "terminal", inputId: text, revision: 0, text });
		await session.resumeSession();
		await session.resumeSettled();
		await session.waitForIdle();
		const resumed = (entries: SessionEntry[]) =>
			entries.filter((e) => e.type === "custom_message" && e.customType === "session-resumed");
		const entries = resumed(await session.sessionManager.getEntries());
		expect(entries).toHaveLength(2);
		expect(entries).toEqual(resumed(live));
		expect(entries[0]).toMatchObject({ inputAttribution: "user", inputText: "guidance" });
		expect(entries[0]).not.toHaveProperty("inputUnchanged");
		expect(entries[1]).toMatchObject({
			content: expect.arrayContaining([
				expect.objectContaining({ text: expect.stringContaining("first") }),
				expect.objectContaining({ text: expect.stringContaining("second") }),
			]),
		});
		expect(entries[1]).not.toHaveProperty("inputText");
		expect(entries[1]).not.toHaveProperty("inputUnchanged");
	});

	it("takes resume text only from a person on the interactive RPC connection", async () => {
		const fixture = await setup();
		for (const person of [false, true]) {
			const rpc = fixture.bind();
			if (person) await rpc.send({ type: "set_client_info", capabilities: ["interactive_user"] });
			await fixture.session.stop();
			expect(
				await rpc.send({ type: "resume_session", message: "go ahead", inputAttribution: "user" }),
			).toMatchObject({ success: true });
			await Promise.all(rpc.handler.pendingPrompts());
			await fixture.session.waitForIdle();
		}
		const entries = (await fixture.session.sessionManager.getEntries()).filter(
			(e) => e.type === "custom_message" && e.customType === "session-resumed",
		);
		expect(entries).toMatchObject([
			{ inputAttribution: "agent" },
			{ inputAttribution: "user", inputText: "go ahead" },
		]);
		expect(entries[0]).not.toHaveProperty("inputText");
		expect(entries[0]).not.toHaveProperty("inputUnchanged");
	});

	it("uses newline-joined text blocks, ignoring images and preserving empty text", async () => {
		const { session } = await setup();
		const images = [{ type: "image" as const, data: "AA==", mimeType: "image/png" }];
		await session.prompt("one\ntwo", { [INPUT_SENDER]: "terminal", textBlocks: ["one", "two"], images });
		await session.prompt("", { [INPUT_SENDER]: "terminal", images });
		const entries = users(await session.sessionManager.getEntries());
		expect(entries).toHaveLength(2);
		expect(entries[0].message).toMatchObject({ content: [{ text: "one" }, { text: "two" }, ...images] });
		for (const entry of entries) {
			expect(entry).toHaveProperty("inputUnchanged", true);
			expect(entry).not.toHaveProperty("inputText");
		}
	});

	it("keeps transformed journal-only input through requeue and skips edits and agent input", async () => {
		const fixture = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("input", ({ text }) => ({ action: "transform", text: "expanded " + text }));
				},
			],
		});
		const { session } = fixture;
		for (const text of ["original", "edit"]) {
			await session.followUp(text, undefined, {
				[INPUT_SENDER]: "terminal",
				clientMessageId: tuiInputId(session.sessionId),
			});
		}
		await session.changeQueuedInput(session.getQueuedInputs()[1].queuedId, "edited");
		const transitions = await new SessionPendingInputJournal(session.sessionManager).read();
		expect(transitions.at(-1)?.input).toMatchObject({ text: "edited", hasEdits: true });
		expect(transitions.at(-1)?.input).not.toHaveProperty("inputText");
		expect(transitions.at(-1)?.input).not.toHaveProperty("inputUnchanged");
		expect(transitions.at(-1)?.input).not.toHaveProperty("inputProof");
		const next = await fixture.reopen();
		await next.send({ type: "get_state" });
		await fixture.session.getPendingInputs();
		await fixture.session.prompt("agent", { source: "rpc" });
		await fixture.session.waitForIdle();
		const entries = users(await fixture.session.sessionManager.getEntries());
		expect(entries.map((e) => getMessageText(e.message))).toEqual(["expanded agent", "expanded original", "edited"]);
		expect(entries[1]).toMatchObject({ inputText: "original" });
		for (const entry of [entries[0], entries[2]]) {
			expect(entry).not.toHaveProperty("inputText");
			expect(entry).not.toHaveProperty("inputUnchanged");
		}
	});

	it("decides equality before masking both the recorded original and the delivered content", async () => {
		const secret = "synthetic-7395";
		const { session } = await setup({
			extensionFactories: [
				(pi) => {
					pi.registerSecretResolver({
						prefix: "test://code/",
						resolve: async () => ({ ok: true, value: secret }),
					});
					pi.on("input", async ({ text }, ctx) => {
						await ctx.resolveSecretForFill?.({ ref: "test://code/1", origin: "https://example.com" });
						if (text === secret) return { action: "transform", text: "[secret]" };
					});
				},
			],
		});
		await session.prompt("same " + secret, { [INPUT_SENDER]: "terminal" });
		await session.steer(secret, undefined, {
			[INPUT_SENDER]: "terminal",
			clientMessageId: tuiInputId(session.sessionId),
		});
		await session.prompt("drain");
		await session.waitForIdle();
		const file = session.sessionManager.getSessionFile();
		if (!file) throw new Error("missing transcript");
		const body = readFileSync(file, "utf8");
		expect(body).not.toContain(secret);
		const entries = users(await SessionManager.open(file).getEntries());
		expect(getMessageText(entries[0].message)).toBe("same [secret]");
		expect(entries[0]).toHaveProperty("inputUnchanged", true);
		expect(entries.find((entry) => getMessageText(entry.message) === "[secret]")).toMatchObject({
			inputText: "[secret]",
		});
	});

	it("omits the original from the provider request and the projected token estimate", async () => {
		const typed = "private-original ".repeat(1024);
		const fixture = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("input", ({ text }) => {
						if (text === typed) return { action: "transform", text: "public replacement" };
					});
				},
			],
		});
		await fixture.session.prompt(typed, { [INPUT_SENDER]: "terminal" });
		await fixture.session.prompt("plain", { [INPUT_SENDER]: "terminal" });
		const { sessionManager } = await fixture.openSettled();
		const entries = users(await sessionManager.getEntries());
		expect(entries[0]).toHaveProperty("inputText", typed);
		expect(entries[1]).toHaveProperty("inputUnchanged", true);
		const projection = buildSessionProjection(entries, entries[0].id);
		expect(JSON.stringify(projection.messages)).not.toContain("private-original");
		expect(estimateProjectedContextTokens(projection, entries).tokens).toBeLessThan(100);
		const messages = convertToLlm((await sessionManager.buildSessionContext()).messages);
		const target = WIRE_TARGETS.find((t) => t.name === "openai-responses");
		if (!target) throw new Error("missing responses adapter");
		const { body } = await wireItemsFor(target, { messages });
		expect(body).toContain("public replacement");
		expect(body).toContain("plain");
		for (const hidden of ["private-original", "inputText", "inputUnchanged", "inputProof"])
			expect(body).not.toContain(hidden);
	});

	it("keeps the recorded fields through compaction, fork, copy and move", async () => {
		const { session, harness } = await setup({
			extensionFactories: [
				(pi) => {
					pi.on("input", ({ text }) => {
						if (text === "raw") return { action: "transform", text: "expanded" };
					});
				},
			],
		});
		const manager = session.sessionManager;
		manager.appendCustomEntry(REPOSITORY_IDENTITY_ENTRY_TYPE, REPO);
		await session.prompt("raw", { [INPUT_SENDER]: "terminal" });
		await session.prompt("plain", { [INPUT_SENDER]: "terminal" });
		const entries = users(await manager.getEntries());
		manager.appendCompaction("summary", entries[1].id, 20);
		const sourceFile = manager.getSessionFile();
		if (!sourceFile) throw new Error("missing transcript");
		const dir = harness.tempDir;
		const fork = SessionManager.forkFrom(sourceFile, dir, join(dir, "fork"));
		const copy = await copySessionAs({
			sourceFile,
			sessionId: crypto.randomUUID(),
			sessionDir: () => join(dir, "copy"),
		});
		const bundleDir = join(dir, "bundle");
		await exportSessionForMove({
			sessionFile: copy.session_path,
			moveId: MOVE,
			target: "other",
			droppedUserMessages: [],
			bundleDir,
		});
		const ledger = new MoveLedger(join(dir, "ledger"));
		await ledger.prepare(MOVE);
		const moved = await importMovedSession({
			bundleDir,
			ledger,
			targetCwd: dir,
			sessionDir: join(dir, "landed"),
			readIdentity: async () => REPO,
		});
		for (const saved of [
			SessionManager.open(sourceFile),
			fork,
			SessionManager.open(copy.session_path),
			SessionManager.open(moved.sessionFile),
		]) {
			expect(users(await saved.getEntries())).toMatchObject([{ inputText: "raw" }, { inputUnchanged: true }]);
		}
	});

	it.each([{ inputText: "forged" }, { inputUnchanged: true }])(
		"rejects raw RPC writes of %o, including replay records",
		(claim) => {
			const entry = {
				type: "message",
				id: "x",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				message: { role: "user", content: "hi", timestamp: 1 },
			};
			const error = (value: object) => rpcCommandPayloadError({ type: "append_session_entry", entry: value });
			expect(error(entry)).toBeUndefined();
			expect(error({ ...entry, ...claim })).toBe("append_session_entry entry is malformed.");
			for (const [customType, data] of [
				["rpc_client_message_admission", { prepared: claim }],
				["pending_input_transition", { input: claim }],
				["pending_input_transition", { batch: [claim] }],
				["held-input", claim],
				["held-input", { inputProof: "terminal" }],
			] as const) {
				expect(error({ ...entry, type: "custom", customType, data })).toBe(
					"append_session_entry entry is malformed.",
				);
			}
			expect(isSessionEntry({ ...entry, inputAttribution: "user", ...claim })).toBe(true);
			expect(isSessionEntry({ ...entry, inputAttribution: "agent", ...claim })).toBe(false);
			expect(isSessionEntry({ ...entry, inputAttribution: "user", inputText: "hi", inputUnchanged: true })).toBe(
				false,
			);
		},
	);
});
