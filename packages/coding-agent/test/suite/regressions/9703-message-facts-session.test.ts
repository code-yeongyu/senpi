import { rmSync } from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { fauxAssistantMessage, type FauxResponseStep, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { estimateTokens } from "../../../src/core/compaction/index.ts";
import { estimateTotalTokens } from "../../../src/core/compaction/overflow-retry.ts";
import { convertToLlm } from "../../../src/core/messages.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "../harness.ts";
import { observeKeptFacts } from "../../../src/core/message-facts.ts";
import { isSkeleton } from "../../../src/core/session-entry-skeleton.ts";
import type { SessionEntry } from "../../../src/core/session-manager.ts";

// senpi#9703, senpi#9704: whatever a session does to its messages, the kept estimates and the reply-language notes equal
// ones computed from scratch. The suite-wide guard is off, so each declared edit has to hold on its own here.
observeKeptFacts(undefined);

const ORIGIN = "https://accounts.example.com";
const harnesses: Harness[] = [];
afterEach(() => {
	while (harnesses.length > 0) harnesses.pop()?.cleanup();
});

/** mulberry32: the same sequence for the same seed. */
function randomFrom(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (state + 0x6d2b79f5) | 0;
		let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
		mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
		return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
	};
}

const secretOf = (step: number) => `비밀번호-${step}-${"열쇠".repeat(60)}`;

function expectFresh(messages: readonly AgentMessage[], where: string): void {
	const copies = messages.map((message) => ({ ...message }));
	const kept = {
		wire: estimateTotalTokens([...messages]),
		base: messages.map((message) => estimateTokens(message)),
		request: convertToLlm([...messages]),
	};
	expect(kept, where).toEqual({
		wire: estimateTotalTokens(copies),
		base: copies.map((message) => estimateTokens(message)),
		request: convertToLlm(copies),
	});
}

/** The messages the session's own copy holds itself: a loaded entry is a skeleton, whose content only an awaited read has. */
function mirroredMessages(entries: readonly SessionEntry[]): AgentMessage[] {
	return entries.flatMap((entry) => (entry.type === "message" && !isSkeleton(entry) ? [entry.message] : []));
}

/** Prices messages wherever an extension meets them, and edits them wherever it may. */
function pricingExtension(
	editsContext: boolean,
	step: () => number,
	persisted: () => Promise<AgentMessage[]>,
	live: () => AgentMessage[],
): (pi: ExtensionAPI) => void {
	return (pi) => {
		pi.registerSecretResolver({
			prefix: "test://step/",
			resolve: async ({ ref }) => ({ ok: true, value: secretOf(Number(ref.slice("test://step/".length))) }),
		});
		pi.registerTool({
			name: "work",
			label: "work",
			description: "Returns text, and a picture for some",
			parameters: Type.Object({ lines: Type.Number(), picture: Type.Boolean(), fill: Type.Boolean() }),
			execute: async (_id, { lines, picture, fill }, _signal, _update, ctx) => {
				if (fill) await ctx.resolveSecretForFill?.({ ref: `test://step/${step()}`, origin: ORIGIN });
				return {
					content: [
						{ type: "text", text: "결과 result line\n".repeat(lines) },
						...(picture
							? [{ type: "image" as const, data: "iVBORw0K".repeat(6_000), mimeType: "image/png" }]
							: []),
					],
					details: {},
				};
			},
		});
		pi.on("message_update", (event) => expectFresh([event.message], "streaming partial"));
		pi.on("message_end", (event) => {
			expectFresh([event.message], "finished message");
			if (event.message.role !== "assistant") return;
			const block = event.message.content.find((part) => part.type === "text");
			if (block) block.text = `${block.text} 덧붙임 appended in place`;
		});
		pi.on("message_end", (event) => {
			expectFresh([event.message], "finished message, after another handler edited it");
			if (event.message.role !== "assistant") return;
			return {
				message: { ...event.message, content: [...event.message.content, { type: "text", text: "끝 end" }] },
			};
		});
		pi.on("message_end", (event) => {
			expectFresh([event.message], "finished message, replaced");
			expectFresh(live(), "live messages, before the replacement reaches them");
		});
		if (editsContext) {
			pi.on("context", (event) => {
				expectFresh(event.messages, "context before the edit");
				for (const message of event.messages) {
					if (message.role === "user") message.content = [{ type: "text", text: "짧게 shortened by a hook" }];
				}
			});
		}
		pi.on(
			"context",
			async (event) => {
				expectFresh(event.messages, "context");
				expectFresh(await persisted(), "persisted, during a run");
			},
			{ mutatesMessages: false },
		);
	};
}

async function runSequence(seed: number): Promise<Set<string>> {
	const random = randomFrom(seed);
	let step = 0;
	const failures: string[] = [];
	const harness: Harness = await createHarness({
		persistSession: true,
		settings: { compaction: { keepRecentTokens: 1 } },
		extensionFactories: [
			pricingExtension(
				random(2) === 0,
				() => step,
				async () => (await harness.sessionManager.buildSessionContext()).messages,
				() => harness.agent.state.messages,
			),
		],
	});
	harnesses.push(harness);
	const { session, sessionManager } = harness;
	harness.getExtensionRunner().onError((error) => failures.push(error.error));
	const store = sessionManager.getResidentStore();

	const turn = async (): Promise<void> => {
		const calls = random(3);
		const responses: FauxResponseStep[] = Array.from({ length: calls }, (_, call) =>
			fauxAssistantMessage(
				[
					{ type: "text", text: "살펴볼게요 let me look ".repeat(1 + random(20)) },
					fauxToolCall("work", {
						lines: 1 + random(3) * 700,
						picture: random(2) === 0,
						fill: call === 0 && random(2) === 0,
					}),
				],
				{ stopReason: "toolUse" },
			),
		);
		harness.setResponses([...responses, fauxAssistantMessage("완료 done ".repeat(1 + random(30)))]);
		await session.prompt(`요청 request ${secretOf(step)} ${"detail ".repeat(random(200))}`);
		await session.waitForIdle();
	};
	const idleRelease = async (): Promise<void> => {
		expectFresh(session.messages, "before the release");
		session.releaseSettledSessionMemory({ aggressive: true });
		await store.spillAllResidentAsync(0);
		expectFresh(harness.agent.state.messages, "released");
		expectFresh(mirroredMessages(sessionManager.getBranchStructure()), "released, in the session's own copy");
	};
	const steps: Record<string, () => Promise<void>> = {
		turn,
		idleRelease,
		async lostBlobs() {
			await idleRelease();
			rmSync(store.resolvedBlobsDir() ?? "", { recursive: true, force: true });
			await turn();
		},
		async compaction() {
			harness.setResponses([fauxAssistantMessage("요약 summary"), fauxAssistantMessage("요약 summary")]);
			await session.compact().catch((error: Error) => {
				if (!/nothing to compact|already compacted|too small/i.test(error.message)) throw error;
			});
		},
		async branchSwitch() {
			const users = (await sessionManager.getBranch()).filter(
				(entry) => entry.type === "message" && entry.message.role === "assistant",
			);
			const target = users[random(users.length)];
			if (target) await session.navigateTree(target.id, { summarize: false });
		},
	};
	const names = Object.keys(steps);
	const taken = new Set<string>();
	await turn();
	for (step = 1; step <= 12; step++) {
		const name = names[random(names.length)] ?? "turn";
		taken.add(name);
		await steps[name]?.();
		expectFresh(session.messages, `seed ${seed}, step ${step}: ${name}`);
		expectFresh((await sessionManager.buildSessionContext()).messages, `seed ${seed}, step ${step}: persisted`);
		expectFresh(
			mirroredMessages(sessionManager.getBranchStructure()),
			`seed ${seed}, step ${step}: ${name}, mirrored`,
		);
		expectFresh(
			(await sessionManager.getBranch()).flatMap((entry) => (entry.type === "message" ? [entry.message] : [])),
			`seed ${seed}, step ${step}: ${name}, read from the branch`,
		);
	}
	expect(failures).toEqual([]);
	return taken;
}

describe("message facts over a session's life (senpi#9703)", () => {
	it("equal a from-scratch estimate after every step of a random sequence", async () => {
		const taken = new Set<string>();
		for (const seed of [9703, 41, 7]) for (const name of await runSequence(seed)) taken.add(name);

		expect([...taken].sort()).toEqual(["branchSwitch", "compaction", "idleRelease", "lostBlobs", "turn"]);
	});
});
