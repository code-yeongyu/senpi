/**
 * R3 hand_link approvals (HAP5): a hand_link hand never runs under the implicit `full-access` preset. It runs under
 * `workspace` (or a stricter preset the owner configured), and what that preset asks about is answered only by this
 * machine's host gate (`hostApproved` on the call), never by a dialog: without it, the ask is refused.
 */
import { afterEach, describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { HAND_LINK_HAND_OPTIONS } from "../../src/modes/rpc/hand-link-endpoint.ts";
import { createLooplessHand } from "../../src/modes/rpc/remote-executor-scope.ts";
import { handProbe, probeTools } from "../suite/rpc-hand-link-support.ts";
import { cleanupHands, handConfiguration, handDirs } from "./remote-hand-fixture.ts";

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	await Promise.allSettled(closers.splice(0).map((close) => close()));
	await cleanupHands();
});

async function handLinkHand(extraArgs: readonly string[] = []) {
	const dirs = await handDirs("hap5");
	const hand = createLooplessHand(handConfiguration(dirs, extraArgs), {
		...HAND_LINK_HAND_OPTIONS,
		extensionFactories: [probeTools(handProbe())],
	});
	closers.push(() => hand.close());
	const scope = await hand.openScope({ id: "scope", root: dirs.cwd });
	const count = (hostApproved: boolean) =>
		scope.run({
			name: "count",
			toolCallId: `t-${String(hostApproved)}`,
			arguments: {},
			signal: new AbortController().signal,
			nested: () => Promise.reject(new Error("this loop serves no planes")),
			...(hostApproved ? { hostApproved: true as const } : {}),
		});
	return { dirs, scope, count };
}
const text = (result: { content: ReadonlyArray<{ type: string; text?: string }> }) =>
	result.content.map((part) => part.text ?? "").join("");

describe("HAP5 a hand_link hand's preset", () => {
	it("is workspace under the implicit full-access default: an ask without the host's approval is refused", async () => {
		const { dirs, count } = await handLinkHand();
		const refused = await count(false);
		expect(refused.isError).toBe(true);
		expect(text(refused)).toContain("Permission required for count");
		expect(existsSync(join(dirs.cwd, "count.txt"))).toBe(false);
	});

	it("answers its ask with the host gate's approval, once, with nothing asked of anyone", async () => {
		const { dirs, count } = await handLinkHand();
		expect(text(await count(true))).toBe(`counted in ${dirs.cwd}`);
		expect(existsSync(join(dirs.cwd, "count.txt"))).toBe(true);
		expect((await count(false)).isError).toBe(true);
	});

	it("is workspace even when the owner's flags name full-access", async () => {
		const { count } = await handLinkHand(["--permission-preset", "full-access"]);
		expect(text(await count(false))).toContain("Permission required for count");
	});

	it("keeps a stricter preset the owner configured: bash, which workspace allows, still asks under read-only", async () => {
		const bash = async (extraArgs: readonly string[]) => {
			const { scope } = await handLinkHand(extraArgs);
			return scope.run({
				name: "bash",
				toolCallId: "t-bash",
				arguments: { command: "echo ran" },
				signal: new AbortController().signal,
				nested: () => Promise.reject(new Error("this loop serves no planes")),
			});
		};
		expect(text(await bash([]))).toContain("ran");
		const strict = await bash(["--permission-preset", "read-only"]);
		expect(strict.isError).toBe(true);
		expect(text(strict)).toContain("Permission required for bash");
	});
});
