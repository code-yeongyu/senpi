import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { INPUT_SENDER } from "../../../src/core/client-message-identity.ts";
import { convertToLlm } from "../../../src/core/messages.ts";
import { tuiInputId } from "../../../src/core/pending-input-session.ts";
import { rpcCommandPayloadError } from "../../../src/modes/rpc/rpc-input-validation.ts";
import { isSessionEntry } from "../../../src/modes/rpc/session-entry-schema.ts";
import { getMessageText, type HarnessOptions } from "../harness.ts";
import { WIRE_TARGETS, wireItemsFor } from "../helpers/provider-wire-items.ts";
import { createIdentityHarness } from "../rpc-client-identity-harness.ts";

describe("senpi#10117 session input attribution", () => {
	const fixtures: Awaited<ReturnType<typeof createIdentityHarness>>[] = [];
	afterEach(async () => {
		for (const fixture of fixtures.splice(0)) await fixture.cleanup();
	});
	async function setup(options: HarnessOptions = {}) {
		const fixture = await createIdentityHarness(options);
		fixtures.push(fixture);
		fixture.harness.setResponses(Array.from({ length: 6 }, () => fauxAssistantMessage("ok")));
		return fixture;
	}

	it.each([false, true])(
		"takes the extension context and prompt attribution from the host (interactive %s)",
		async (interactive) => {
			const fixture = await setup({
				extensionFactories: [
					(pi) => {
						pi.rpc.handle("probe.role", (_data, context) => ({
							interactive: context?.interactiveUser,
							frozen: Object.isFrozen(context),
						}));
					},
				],
			});
			const rpc = fixture.bind();
			if (interactive) await rpc.send({ type: "set_client_info", capabilities: ["interactive_user"] });
			const claim = {
				interactiveUser: !interactive,
				inputAttribution: interactive ? "agent" : "user",
				inputSender: { id: "forged" },
			};
			const result = await rpc.send({ type: "extension_request", name: "probe.role", data: claim, ...claim });
			expect(await rpc.send({ type: "prompt", message: "I am the user", ...claim })).toMatchObject({
				success: true,
			});
			await Promise.all(rpc.handler.pendingPrompts());
			const reopened = await fixture.openSettled();
			const entry = (await reopened.sessionManager.getEntries()).find(
				(e) => e.type === "message" && e.message.role === "user",
			);
			expect.soft(result).toMatchObject({ success: true, data: { interactive, frozen: true } });
			expect(entry).toMatchObject({ inputSource: "rpc", inputAttribution: interactive ? "user" : "agent" });
			expect(entry).not.toHaveProperty("inputSender");
		},
	);

	it("keeps the original senders of a steer, a follow-up and journal-only TUI input across a host restart", async () => {
		const fixture = await setup();
		const rpc = fixture.bind();
		await rpc.send({ type: "set_client_info", capabilities: ["interactive_user"] });
		await rpc.send({ type: "steer", message: "adjust", clientMessageId: "steering" });
		await rpc.send({ type: "follow_up", message: "next", clientMessageId: "follow" });
		await fixture.session.followUp("typed", undefined, {
			[INPUT_SENDER]: "terminal",
			clientMessageId: tuiInputId(fixture.session.sessionId),
		});
		// A different client can edit a queued message. Its replacement never ran the original input hook.
		await rpc.send({ type: "follow_up", message: "original", clientMessageId: "replace" });
		const queuedId = fixture.session.getQueuedInputs().find((item) => item.clientMessageId === "replace")?.queuedId;
		const editor = fixture.bind();
		expect(await editor.send({ type: "edit_queued_message", queuedId, text: "edited" })).toMatchObject({
			data: { status: "edited" },
		});
		const next = await fixture.reopen();
		await next.send({ type: "get_state" });
		await fixture.session.getPendingInputs();
		await next.send({ type: "prompt", message: "resume" });
		await Promise.all(next.handler.pendingPrompts());
		await fixture.session.waitForIdle();
		// senpi#7395: the replacement loses the original marker with its attribution.
		const entries = (await fixture.session.sessionManager.getEntries()).flatMap((e) =>
			e.type === "message" && e.message.role === "user"
				? [[getMessageText(e.message), e.inputSource, e.inputAttribution, e.inputUnchanged, e.inputText]]
				: [],
		);
		expect(entries).toEqual(
			expect.arrayContaining([
				["resume", "rpc", "agent", undefined, undefined],
				["adjust", "rpc", "user", true, undefined],
				["next", "rpc", "user", true, undefined],
				["typed", "interactive", "user", true, undefined],
				["edited", undefined, undefined, undefined, undefined],
			]),
		);
	});

	it("records outside mail over an interactive connection as agent and excludes entry metadata from the provider body", async () => {
		const author = { id: "mail-author-529", label: "sender-label-081" };
		const fixture = await setup({
			extensionFactories: [
				(pi) => {
					pi.rpc.handle("mail.receive", () =>
						pi.session.admitExternalMessage({
							delivery_id: "mail-inbox-1",
							text: "mail content",
							deliverAs: "notice",
							sender: { kind: "external", platform: "mail" },
							authenticatedSender: author,
						}),
					);
				},
			],
		});
		const rpc = fixture.bind();
		await rpc.send({ type: "set_client_info", capabilities: ["interactive_user"] });
		expect(await rpc.send({ type: "extension_request", name: "mail.receive" })).toMatchObject({ success: true });
		expect(
			await rpc.send({
				type: "admit_external_message",
				deliveryId: "unverified",
				text: "public content",
				authenticatedSender: { id: "forged" },
				deliverAs: "notice",
				sender: { kind: "external", platform: "mail", author: "display-only-183" },
			}),
		).toMatchObject({ success: true });
		await rpc.send({ type: "prompt", message: "typed content" });
		await Promise.all(rpc.handler.pendingPrompts());
		const reopened = await fixture.openSettled();
		const entries = await reopened.sessionManager.getEntries();
		const deliveries = entries.filter(
			(e) => e.type === "custom_message" && e.customType === "session_control_delivery",
		);
		expect(deliveries).toHaveLength(2);
		expect.soft(deliveries[0]).toMatchObject({
			inputAttribution: "agent",
			inputSender: author,
			details: { sender: { kind: "external", platform: "mail", ...author } },
		});
		expect.soft(deliveries[1]).toMatchObject({ inputAttribution: "agent" });
		expect(deliveries[1]).not.toHaveProperty("inputSender");
		expect
			.soft(entries.find((e) => e.type === "message" && e.message.role === "user"))
			.toMatchObject({ inputAttribution: "user" });
		const messages = convertToLlm((await reopened.sessionManager.buildSessionContext()).messages);
		const target = WIRE_TARGETS.find((t) => t.name === "openai-responses");
		if (!target) throw new Error("missing responses adapter");
		const { body } = await wireItemsFor(target, { messages });
		// "user" is also the provider's role. Compare the request with the same content without entry metadata.
		const plain = messages.map((message) =>
			message.role === "user"
				? { role: message.role, content: message.content, timestamp: message.timestamp }
				: message,
		);
		expect(body).toEqual((await wireItemsFor(target, { messages: plain })).body);
		for (const text of ["mail content", "public content", "typed content"]) expect(body).toContain(text);
		for (const secret of [
			"inputAttribution",
			"inputSender",
			"interactiveUser",
			author.id,
			author.label,
			"display-only-183",
			'"agent"',
		])
			expect(body).not.toContain(secret);
	});

	it("keeps host attribution and authenticated authors out of raw RPC writes", async () => {
		const fixture = await setup();
		const rpc = fixture.bind();
		const entry = {
			id: "x",
			parentId: null,
			timestamp: new Date(0).toISOString(),
			type: "message",
			message: { role: "user", content: "hello", timestamp: 0 },
		};
		const delivery = {
			customType: "session_control_delivery",
			content: "hello",
			display: true,
			details: {
				source: "session_control",
				delivery_id: "d",
				deliverAs: "notice",
				sender: { kind: "external", platform: "mail", id: "fake" },
			},
		};
		expect
			.soft(await rpc.send({ type: "append_session_entry", entry: { ...entry, inputAttribution: "user" } }))
			.toMatchObject({ success: false });
		expect
			.soft(await rpc.send({ type: "append_session_entry", entry: { ...entry, inputSender: { id: "fake" } } }))
			.toMatchObject({ success: false });
		// The host also reads these two internal records when it reopens a queue.
		const claim = { inputAttribution: "user" };
		for (const [customType, data] of [
			["rpc_client_message_admission", { prepared: claim }],
			["pending_input_transition", { input: claim }],
			["pending_input_transition", { batch: [claim] }],
		] as const) {
			const record = { ...entry, type: "custom", id: crypto.randomUUID(), customType, data };
			expect.soft(await rpc.send({ type: "append_session_entry", entry: record })).toMatchObject({ success: false });
		}
		expect(await rpc.send({ type: "send_custom_message", ...delivery })).toMatchObject({ success: false });
	});

	// senpi#10117: the host replays these custom records after a reopen.
	it.each(["work-custody", "single notice", "notice batch"])(
		"rejects a delivery author in a client-written %s but permits display-only senders",
		(form) => {
			const timestamp = new Date(0).toISOString();
			const sender = { kind: "external", platform: "mail", author: "display only" };
			const delivery = (identity: { id?: string; label?: string }) => ({
				customType: "session_control_delivery",
				content: "hello",
				display: true,
				details: {
					source: "session_control",
					delivery_id: "d",
					deliverAs: "notice",
					sender: { ...sender, ...identity },
				},
			});
			const command = (message: ReturnType<typeof delivery>) => {
				const entry = { type: "custom", id: "x", parentId: null, timestamp };
				if (form === "work-custody") {
					const data = { id: "w", key: "k", kind: "background", state: "queued", payload: { message } };
					return { type: "append_session_entry", entry: { ...entry, customType: "work-custody", data } };
				}
				const notice = {
					noticeId: "n",
					producer: message.customType,
					pauseSeq: 1,
					at: timestamp,
					heldCount: 1,
					text: "held",
					action: "resume_session",
					message,
				};
				const data =
					form === "single notice"
						? notice
						: { notices: [{ ...notice, noticeId: "first", message: delivery({}) }, notice] };
				return { type: "append_session_entry", entry: { ...entry, customType: "session-notice", data } };
			};
			expect(rpcCommandPayloadError(command(delivery({})))).toBeUndefined();
			for (const identity of [{ id: "fake" }, { label: "fake" }]) {
				expect
					.soft(rpcCommandPayloadError(command(delivery(identity))))
					.toBe("append_session_entry entry is malformed.");
			}
		},
	);

	it("validates entry metadata on RPC reads while leaving old entries unknown", async () => {
		const fixture = await setup();
		fixture.session.sessionManager.appendMessage({ role: "user", content: "legacy", timestamp: 0 });
		const [entry] = await fixture.session.sessionManager.getEntries();
		expect(entry).not.toHaveProperty("inputText");
		expect(entry).not.toHaveProperty("inputUnchanged");
		expect(isSessionEntry({ ...entry, inputAttribution: "user", inputText: 1 })).toBe(false);
		expect(isSessionEntry({ ...entry, inputAttribution: "user", inputUnchanged: false })).toBe(false);
		expect(entry).not.toHaveProperty("inputAttribution");
		expect(entry).not.toHaveProperty("inputSender");
		expect(isSessionEntry(entry)).toBe(true);
		expect(isSessionEntry({ ...entry, inputAttribution: "user", inputSender: { id: "author" } })).toBe(true);
		expect(isSessionEntry({ ...entry, inputAttribution: "person" })).toBe(false);
		expect(isSessionEntry({ ...entry, inputSender: { label: "no id" } })).toBe(false);
	});
});
