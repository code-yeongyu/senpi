// senpi#10273. A limit ended the turn and nothing is armed to try again: the session is quiet, so a client may switch the
// model. The time the provider named stays readable as a record.
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, expect, it, vi } from "vitest";
import goalExtension from "../../../src/core/extensions/builtin/goal/index.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { buildRpcSessionState } from "../../../src/modes/rpc/rpc-session-state.ts";
import { createHarness, type Harness } from "../harness.ts";

const harnesses: Harness[] = [];
afterEach(() => {
	vi.useRealTimers();
	while (harnesses.length) harnesses.pop()?.cleanup();
});

async function open(sibling?: Harness): Promise<Harness> {
	const file = sibling?.sessionManager.getSessionFile();
	const h = await createHarness({
		models: [{ id: "limited" }, { id: "free" }],
		persistSession: true,
		settings: { retry: { enabled: false } },
		extensionFactories: [{ factory: goalExtension, path: "<builtin:goal>" }],
		...(sibling && file
			? {
					siblingOf: sibling,
					sessionManager: SessionManager.open(file),
					cwd: sibling.tempDir,
					restoreSessionContext: true,
				}
			: {}),
	});
	harnesses.push(h);
	await h.session.bindExtensions({ mode: "rpc" });
	return h;
}

/** The next time the lifecycle reports `state`; subscribe before the trigger. */
function lifecycle(h: Harness, state: "failed" | "done"): Promise<void> {
	return new Promise((resolve) => {
		const stop = h.session.subscribe((event) => {
			if (event.type !== "session_lifecycle" || event.lifecycle.state !== state) return;
			stop();
			resolve();
		});
	});
}

const RESET = "2099-01-01T00:00:00.000Z";

it.each([
	["before", "the time the provider named", 0],
	["after", "that time, and after a reopen", Date.parse(RESET) + 60_000],
] as const)("is quiet and switches its model %s %s", async (_when, _name, later) => {
	let h = await open();
	h.setResponses([
		fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: `429 usage limit reached; blocked until ${RESET}`,
		}),
	]);
	const failed = lifecycle(h, "failed");
	await h.session.prompt("do the work");
	await failed;
	if (later > 0) {
		vi.useFakeTimers({ toFake: ["Date"], now: later });
		h.session.dispose();
		h = await open(h);
	}
	expect(h.session.lifecycle.failure?.retryAtMs).toBe(Date.parse(RESET));

	const state = buildRpcSessionState(h.session);
	expect(state.quiescence).toMatchObject({ quiet: true, blockers: [] });
	expect(state.quiescence?.retryAtMs).toBeUndefined();

	const free = h.getModel("free");
	if (free === undefined) throw new Error("no such model");
	await h.session.setModel(free);
	h.setResponses([fauxAssistantMessage("here it is")]);
	const done = lifecycle(h, "done");
	await h.session.prompt("go on");
	await done;
	expect(h.faux.getCallLog().at(-1)?.modelId).toBe("free");
	expect(h.session.lifecycle.failure).toBeUndefined();
	expect(buildRpcSessionState(h.session).quiescence?.quiet).toBe(true);
});
