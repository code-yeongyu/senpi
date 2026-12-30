import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { estimateProjectedContextTokens, trustedUsageIndex } from "../../../src/core/compaction/index.ts";
import { buildSessionProjection, SessionManager } from "../../../src/core/session-manager.ts";
import { ResidentStringStore } from "../../../src/core/session-resident-store.ts";
import { createHarness, type Harness } from "../harness.ts";

// senpi#9702: a provider's usage measured every message before it, so what the next request adds decides what the
// checks before that request read, not how long the session is.
const harnesses: Harness[] = [];
const directories: string[] = [];

afterEach(() => {
	vi.restoreAllMocks();
	for (const harness of harnesses.splice(0)) harness.cleanup();
	for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function answer(text: string, tokens: number, extra: Partial<AssistantMessage> = {}): AssistantMessage {
	const message = fauxAssistantMessage(text, { timestamp: 1 });
	return { ...message, usage: { ...message.usage, input: tokens, totalTokens: tokens }, ...extra };
}

async function materializedByOneRequest(turns: number): Promise<number> {
	const manager = SessionManager.inMemory();
	for (let turn = 0; turn < turns; turn++) {
		manager.appendMessage({ role: "user", content: `question ${turn}`, timestamp: 1 });
		manager.appendMessage(answer(`answer ${turn}`, 1_000));
	}
	const harness = await createHarness({ sessionManager: manager });
	harnesses.push(harness);
	harness.agent.state.messages = (await manager.buildSessionContext()).messages;
	harness.setResponses([answer("done", 1_100)]);
	const materialize = vi.spyOn(ResidentStringStore.prototype, "materialize");
	const materializeAsync = vi.spyOn(ResidentStringStore.prototype, "materializeAsync");
	await harness.session.prompt("next");
	expect(harness.faux.getCallLog()).toHaveLength(1);
	const calls = materialize.mock.calls.length + materializeAsync.mock.calls.length;
	materialize.mockRestore();
	materializeAsync.mockRestore();
	return calls;
}

it("materializes as many messages for a request in a long session as in a short one", async () => {
	expect(await materializedByOneRequest(400)).toBe(await materializedByOneRequest(4));
});

function randomNumbers(seed: number): (below: number) => number {
	let state = seed;
	return (below) => {
		state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
		return Math.floor((state / 2_147_483_648) * below);
	};
}

/** Every kind of entry that a token estimate has a rule for, in an order `seed` decides. */
async function randomSession(seed: number): Promise<SessionManager> {
	const directory = realpathSync(mkdtempSync(join(tmpdir(), "s9702-")));
	directories.push(directory);
	const manager = SessionManager.create(directory, directory);
	const random = randomNumbers(seed);
	for (let step = 0; step < 40; step++) {
		const text = "word ".repeat(1 + random(400));
		const onBranch = manager.getBranchStructure().filter((entry) => entry.type === "message");
		const previous = onBranch[random(onBranch.length)]?.id;
		switch (random(12)) {
			case 0:
				manager.appendMessage(answer(text, 0));
				break;
			case 1:
				manager.appendMessage(answer(text, 5_000, { stopReason: random(2) === 0 ? "aborted" : "error" }));
				break;
			case 2: {
				const failed = random(3) === 0;
				const call = { type: "toolCall" as const, id: `call-${step}`, name: "read", arguments: { path: text } };
				manager.appendMessage(
					answer("", 1_000 + random(9_000), { content: [call], stopReason: failed ? "error" : "toolUse" }),
				);
				manager.appendMessage({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text }],
					isError: false,
					timestamp: 1,
				});
				break;
			}
			case 3:
				if (previous) manager.appendContextEdit(previous, random(2) === 0 ? null : { content: text });
				break;
			case 4:
				if (previous && random(3) === 0) await manager.appendCompaction(text, previous, 9_000);
				break;
			case 5:
				if (previous && random(3) === 0) manager.branch(previous);
				break;
			case 6:
				manager.appendCustomMessageEntry("note", text, true);
				break;
			case 7:
				manager.appendModelChange("faux", `model-${step}`);
				break;
			case 8:
			case 9:
				manager.appendMessage(answer(text, 1_000 + random(9_000)));
				break;
			default:
				manager.appendMessage({ role: "user", content: text, timestamp: 1 });
		}
	}
	manager.appendMessage(answer("last", random(2) === 0 ? 0 : 7_000));
	return manager;
}

describe("trustedUsageIndex", () => {
	it.each(["appended", "reopened"])(
		"lets an estimate skip the bodies of measured messages: %s session",
		async (kind) => {
			let skipped = 0;
			let counted = 0;
			for (let seed = 1; seed <= 60; seed++) {
				const written = await randomSession(seed);
				const file = written.getSessionFile();
				if (!file) throw new Error("Expected a persisted session");
				const manager = kind === "appended" ? written : SessionManager.open(file);
				const branch = await manager.getBranch();
				const whole = await manager.buildSessionProjection();
				const structure = buildSessionProjection(manager.getBranchStructure(), manager.getLeafId());

				const index = trustedUsageIndex(structure, manager.getBranchStructure());
				const from = (index ?? -1) + 1;
				const messages = [...structure.messages.slice(0, from), ...whole.messages.slice(from)];

				expect(index, `seed ${seed}`).toBe(trustedUsageIndex(whole, branch));
				expect(
					estimateProjectedContextTokens({ ...structure, messages }, manager.getBranchStructure()),
					`seed ${seed}`,
				).toEqual(estimateProjectedContextTokens(whole, branch));
				if (index === undefined) counted++;
				else skipped++;
				written.dispose();
				manager.dispose();
			}
			expect(Math.min(skipped, counted)).toBeGreaterThan(5);
		},
	);
});
