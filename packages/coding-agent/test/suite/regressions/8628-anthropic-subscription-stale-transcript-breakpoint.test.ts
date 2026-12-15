import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage, Context, Message } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	COLD_SEED_OVERFLOW_DIAGNOSTIC,
	forgetColdSeedCalibration,
	restoreColdSeedCalibration,
} from "../../../src/core/extensions/builtin/anthropic-subscription/cold-seed-budget.ts";
import {
	getBinding,
	keepBindingThenClose,
} from "../../../src/core/extensions/builtin/anthropic-subscription/session-reattach.ts";
import {
	assistant,
	blocks,
	claudeCodeExecutable,
	cleanupLanes,
	continuityDetails,
	gatedMarkerTarget,
	type LaneOptions,
	lane,
	type WireRequest,
} from "../../helpers/anthropic-subscription-fake-messages-api.ts";

// senpi#8628 review: a resident session seeded by v2026.12.8-v2026.12.12 keeps senpi's breakpoint in its stored Claude
// Code transcript. A reattach resumes it, and Claude Code sends it uncounted beside its own markers, so the API refuses
// every later turn: a fifth breakpoint, or a 1-hour marker after Claude Code's 5-minute ones.

const OLD_SEED_MARKER = { type: "ephemeral", ttl: "1h" };

function history(): Context {
	const messages: Message[] = [
		{ role: "user", content: "U1", timestamp: 1 },
		assistant([{ type: "text", text: "A1 answer" }], 2),
		{ role: "user", content: "U2", timestamp: 3 },
	];
	return { systemPrompt: "SYSTEM", messages };
}

function followUp(context: Context, answer: AssistantMessage, text: string, timestamp: number): Context {
	return { ...context, messages: [...context.messages, answer, { role: "user", content: text, timestamp }] };
}

/** Puts senpi's breakpoint back on the seed's closing answer in every stored transcript, as v2026.12.8-12.12 wrote it. */
function markStoredSeedAnswer(claudeConfigDir: string): void {
	const projects = join(claudeConfigDir, "projects");
	let marked = 0;
	for (const project of readdirSync(projects)) {
		for (const file of readdirSync(join(projects, project)).filter((name) => name.endsWith(".jsonl"))) {
			const path = join(projects, project, file);
			const entries = readFileSync(path, "utf8")
				.split("\n")
				.filter((line) => line.trim() !== "")
				.map((line) => JSON.parse(line) as { type?: string; message?: { id?: string; content?: unknown } });
			const answer = entries.findLast(
				(entry) => entry.type === "assistant" && entry.message?.id?.startsWith("msg_seed_") === true,
			);
			const last = Array.isArray(answer?.message?.content) ? answer.message.content.at(-1) : undefined;
			if (last?.type !== "text") continue;
			last.cache_control = OLD_SEED_MARKER;
			writeFileSync(path, `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
			marked++;
		}
	}
	expect(marked).toBeGreaterThan(0);
}

function carriesOldMarker(request: WireRequest): boolean {
	return request.messages.some((message) =>
		blocks(message).some((block) => block.text === "A1 answer" && block.cache_control != null),
	);
}

const RESEED_THROWS_SESSION = "stale-seed-marker-reseed-throws";

afterEach(async () => {
	await cleanupLanes();
	// The learned calibration is module state.
	forgetColdSeedCalibration(RESEED_THROWS_SESSION);
});

describe.runIf(claudeCodeExecutable !== undefined)(
	"senpi#8628: a stored transcript that kept senpi's breakpoint",
	() => {
		it.each([
			["the four-breakpoint limit", { ttl: "1h" as const, gatedMarker: "next-to-last" as const }],
			["the lifetime order", { ttl: "5m" as const, gatedMarker: "off" as const }],
		])("resident lane: a turn refused for %s re-seeds once and the session continues", async (_, options) => {
			const { requests, refused, send, claudeConfigDir } = await lane({}, options);
			const sessionId = "stale-seed-marker";
			const first = await send(history(), sessionId);
			expect(first.errorMessage).toBeUndefined();
			markStoredSeedAnswer(claudeConfigDir);
			// The process is gone, as after a restart or the idle reaper; the lineage stays bound and is resumed.
			keepBindingThenClose(sessionId, "test_restart");

			const second = await send(followUp(history(), first, "U3", 5), sessionId);

			expect(second.errorMessage).toBeUndefined();
			expect(refused.length).toBeGreaterThan(0);
			expect(refused.every((index) => carriesOldMarker(requests[index] as WireRequest))).toBe(true);
			expect(carriesOldMarker(requests.at(-1) as WireRequest)).toBe(false);
			expect(continuityDetails(second)).toEqual([
				expect.objectContaining({ kind: "flatten", reason: "cache_breakpoint_rejected", replayMode: "frames" }),
			]);

			const refusedBefore = refused.length;
			const third = await send(followUp(followUp(history(), first, "U3", 5), second, "U4", 7), sessionId);

			expect(third.errorMessage).toBeUndefined();
			expect(refused).toHaveLength(refusedBefore);
			expect(continuityDetails(third)).toEqual([expect.objectContaining({ kind: "delta" })]);
		});

		it("resident lane: a re-seed the API refuses too ends the turn, with no second re-seed", async () => {
			const endpoint: LaneOptions = {};
			const { requests, send, claudeConfigDir } = await lane({}, endpoint);
			const sessionId = "stale-seed-marker-refused";
			const first = await send(history(), sessionId);
			markStoredSeedAnswer(claudeConfigDir);
			keepBindingThenClose(sessionId, "test_restart");
			endpoint.refuseAll = true;

			const second = await send(followUp(history(), first, "U3", 5), sessionId);

			expect(first.errorMessage).toBeUndefined();
			expect(second.stopReason).toBe("error");
			expect(second.errorMessage).toMatch(/maximum of 4 blocks with cache_control/);
			const resumed = requests.slice(1).map(carriesOldMarker);
			const reseeds = resumed.indexOf(false);
			expect(reseeds).toBeGreaterThan(0);
			expect(resumed.slice(reseeds)).not.toContain(true);
			expect(resumed.slice(reseeds)).toHaveLength(resumed.slice(0, reseeds).length);
		});

		it("resident lane: a re-seed that fails before dispatch leaves no stale lineage bound", async () => {
			const { requests, refused, send, claudeConfigDir } = await lane(
				{},
				{ ttl: "1h", gatedMarker: "next-to-last" },
			);
			const sessionId = RESEED_THROWS_SESSION;
			const first = await send(history(), sessionId);
			expect(first.errorMessage).toBeUndefined();
			markStoredSeedAnswer(claudeConfigDir);
			keepBindingThenClose(sessionId, "test_restart");
			// A learned 8x calibration: the resumed delta fits Claude Code, but the whole-history re-seed is over budget
			// and throws before it writes a binding. Only the fallback's forgetBinding drops the refused lineage's checkpoint.
			restoreColdSeedCalibration(sessionId, [
				{
					type: "message",
					message: {
						role: "assistant",
						diagnostics: [
							{
								type: COLD_SEED_OVERFLOW_DIAGNOSTIC,
								timestamp: 1,
								details: { estimatedTokens: 1000, reportedTokens: 8000 },
							},
						],
					},
				},
			]);
			const long = followUp(history(), first, "word ".repeat(24_000), 5);

			const second = await send(long, sessionId);

			expect(second.errorMessage).toMatch(/too long to resend/);
			expect(refused.length).toBeGreaterThan(0);
			expect(getBinding(sessionId)).toBeUndefined();
			const sent = requests.length;
			await send(long, sessionId);
			expect(requests).toHaveLength(sent);
		});

		it("one-shot lane: a request refused for its breakpoints is sent once more without senpi's", async () => {
			const { requests, refused, send } = await lane({ resumeMode: "off" }, { gatedMarker: "moved" });
			const context = followUp(history(), assistant([{ type: "text", text: "A2 answer" }], 4), "U3", 5);

			const result = await send(context, "one-shot-moved-pin");

			expect(result.errorMessage).toBeUndefined();
			expect(refused.length).toBeGreaterThan(0);
			expect(result.diagnostics?.map((diagnostic) => diagnostic.type)).toContain(
				"claude_sdk_oauth_cache_breakpoint_rejected",
			);
			const answered = requests.at(-1) as WireRequest;
			expect(gatedMarkerTarget(answered)?.cache_control).toBeUndefined();
			expect(blocks(answered.messages.at(-2) ?? { role: "assistant", content: [] }).at(-1)?.text).toBe("A2 answer");
		});
	},
);
