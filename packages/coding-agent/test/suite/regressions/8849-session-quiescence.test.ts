import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type {
	HumanWait,
	LifecycleHold,
	LifecycleWaits,
	SessionLifecycle,
} from "../../../src/core/session-lifecycle-types.ts";
import { createRpcConnectionHandler } from "../../../src/modes/rpc/connection-handler.ts";
import { ConnectionQuestionBridge, sessionQuestionBridges } from "../../../src/modes/rpc/connection-question-bridge.ts";
import {
	registerSessionDialogBinding,
	SessionExtensionUiRequests,
} from "../../../src/modes/rpc/session-extension-ui-requests.ts";
import { buildRpcSessionState } from "../../../src/modes/rpc/rpc-session-state.ts";
import { type Harness, makeHarness, makeSink } from "../rpc-connection-harness.ts";

let dir: string;
let harness: Harness;
const since = "2026-11-01T00:00:00.000Z";
const retryAtMs = Date.parse("2099-11-01T00:00:00.000Z");
const hold = (kind: LifecycleHold["kind"]): LifecycleHold => ({ kind, since });
const wait = (kind: HumanWait["kind"]): HumanWait => ({
	kind,
	originSessionId: "root",
	requestId: kind,
	revision: 1,
	since,
});
const stalled: LifecycleWaits = { human: [wait("stalled")], background: [], children: 0 };
const unattended = {
	state: "held",
	holds: [hold("unattended")],
	waitingOn: stalled,
} satisfies Partial<SessionLifecycle>;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "session-quiescence-"));
	harness = makeHarness(dir);
	await harness.runtimeHost.session.bindExtensions({ mode: "rpc", shutdownHandler: () => {} });
});

afterEach(() => {
	vi.restoreAllMocks();
	harness.cleanup();
	rmSync(dir, { recursive: true, force: true });
});

function project(fields: Partial<SessionLifecycle>) {
	const { session } = harness.runtimeHost;
	const lifecycle = { ...session.lifecycle, seq: 42, epoch: 3, humanInputRevision: 9, ...fields };
	vi.spyOn(session, "lifecycle", "get").mockReturnValue(lifecycle);
	return buildRpcSessionState(session).quiescence;
}

// senpi#8849: the same verdict covers terminal states, live input and work behind a hold.
it.each(["done", "failed", "cancelled"] as const)("a %s run can be quiet", (state) => {
	expect(project({ state })).toEqual({
		version: 1,
		seq: 42,
		epoch: 3,
		humanInputRevision: 9,
		quiet: true,
		reason: "ended",
		blockers: [],
	});
});

it("reports an inert stall as quiet before restart", () => {
	expect(project({ state: "waiting_human", waitingOn: stalled })).toMatchObject({
		quiet: true,
		reason: "stalled",
		blockers: [],
	});
});

it("a reopened unattended stall is quiet even though the legacy paused flag is true", () => {
	vi.spyOn(harness.runtimeHost.session, "paused", "get").mockReturnValue(true);
	expect(project(unattended)).toMatchObject({ quiet: true, reason: "unattended", blockers: [] });
});

it.each(["question", "approval", "goal_blocked", "goal_paused", "interrupted_run"] as const)(
	"an unattended hold cannot mask a %s wait",
	(kind) => {
		expect(
			project({ ...unattended, waitingOn: { ...stalled, human: [...stalled.human, wait(kind)] } }),
		).toMatchObject({
			quiet: false,
			blockers: [kind],
		});
	},
);

it.each(["run_fence", "session_hold", "inherited_hold"] as const)("an additional %s blocks", (kind) => {
	expect(project({ ...unattended, holds: [...unattended.holds, hold(kind)] })).toMatchObject({
		quiet: false,
		blockers: [kind],
	});
});

it.each([
	["running", { state: "running" }],
	["children", { state: "waiting_children" }],
	["background", { state: "waiting_background" }],
	["restoring", { restoring: true }],
	["run_paused", { runPaused: true }],
	["children", { ...unattended, waitingOn: { ...stalled, children: 2 } }],
	["background", { ...unattended, waitingOn: { ...stalled, backgroundOmitted: 1 } }],
	["retry", { state: "failed", failure: { reason: "provider_error", retryAtMs } }],
] satisfies [string, Partial<SessionLifecycle>][])("blocks on %s even without a live turn", (blocker, lifecycle) => {
	expect(project(lifecycle)).toMatchObject({ quiet: false, blockers: expect.arrayContaining([blocker]) });
});

it("keeps child, background and scheduled retry evidence beneath a stall", () => {
	const background = [{ source: "provider-retry", activeCount: 1, retryAtMs }];
	expect(project({ ...unattended, waitingOn: { ...stalled, children: 1, background } })).toMatchObject({
		quiet: false,
		blockers: expect.arrayContaining(["children", "background", "retry"]),
		retryAtMs,
	});
});

it("includes live work while a lifecycle update is still pending", () => {
	const { session } = harness.runtimeHost;
	vi.spyOn(session, "isCompacting", "get").mockReturnValue(true);
	vi.spyOn(session, "pendingMessageCount", "get").mockReturnValue(1);
	vi.spyOn(session, "isBashRunning", "get").mockReturnValue(true);
	expect(project(unattended)).toMatchObject({
		quiet: false,
		blockers: expect.arrayContaining(["compacting", "pending_messages", "bash"]),
	});
});

it("get_state reflects an input arriving and settling between reads at the same lifecycle revision", async () => {
	const output = makeSink();
	const handler = createRpcConnectionHandler(harness.runtimeHost, output.sink);
	const { session } = harness.runtimeHost;
	async function read(id: string) {
		const answer = output.waitFor((record) => record.id === id);
		await handler.handleInputLine(JSON.stringify({ type: "get_state", id }));
		return (await answer).data;
	}
	try {
		await handler.ready;
		const { seq, epoch, humanInputRevision } = session.lifecycle;
		const revision = { seq, epoch, humanInputRevision };
		expect(await read("before")).toMatchObject({ quiescence: { ...revision, quiet: true, reason: "idle" } });
		const admission = session.externalAdmission.beginInput();
		try {
			expect(await read("during")).toMatchObject({
				quiescence: { ...revision, quiet: false, blockers: expect.arrayContaining(["input_admission"]) },
			});
		} finally {
			admission.end();
		}
		expect(await read("after")).toMatchObject({ quiescence: { ...revision, quiet: true } });
	} finally {
		await handler.dispose();
	}
});

it("checks the live question and dialog registries before their lifecycle event", async () => {
	const { session } = harness.runtimeHost;
	const bridge = new ConnectionQuestionBridge(() => {});
	sessionQuestionBridges.set(session, bridge);
	const response = bridge.ask({
		requestId: "choice",
		waitForAnswer: true,
		timeoutMs: 30_000,
		questions: [
			{
				id: "path",
				header: "Choice",
				question: "Which path?",
				options: [{ label: "A" }, { label: "B" }],
				multiSelect: false,
			},
		],
	});
	const dialogs = new SessionExtensionUiRequests();
	const unregister = registerSessionDialogBinding(session, { dialogs, grantRequests: new Map() });
	try {
		dialogs.set("dialog", {
			frame: { type: "extension_ui_request", id: "dialog", method: "confirm", title: "Choice", message: "Proceed?" },
			resolve: () => {},
			reject: () => {},
		});
		expect(project(unattended)).toMatchObject({
			quiet: false,
			blockers: expect.arrayContaining(["question", "dialog"]),
		});
	} finally {
		dialogs.cancelAll();
		unregister();
		bridge.cancelAll();
		await response;
		sessionQuestionBridges.delete(session);
	}
	expect(buildRpcSessionState(session).quiescence?.quiet).toBe(true);
});

it("does not confuse a restored delivery with an idle session before it enters the queue", () => {
	const { session } = harness.runtimeHost;
	let owned = true;
	session.externalAdmission.restoreQueued("restored", () => owned);
	expect(buildRpcSessionState(session).quiescence).toMatchObject({
		quiet: false,
		blockers: expect.arrayContaining(["pending_messages"]),
	});
	owned = false;
	expect(buildRpcSessionState(session).quiescence?.quiet).toBe(true);
});

it("keeps the earliest scheduled wake and never copies the provider error", () => {
	vi.spyOn(harness.runtimeHost.session, "retryWait", "get").mockReturnValue({
		until: new Date(retryAtMs - 1000).toISOString(),
		delayMs: 1000,
		kind: "retry",
		error: "private diagnostic",
		attempt: 1,
		maxAttempts: 2,
	});
	const verdict = project({ state: "failed", failure: { reason: "provider_error", retryAtMs } });
	expect(verdict).toMatchObject({ quiet: false, blockers: ["retry"], retryAtMs: retryAtMs - 1000 });
	expect(JSON.stringify(verdict)).not.toContain("private diagnostic");
});

it("still computes quiescence when a minimal fake session omits externalAdmission", () => {
	const minimal = Object.create(harness.runtimeHost.session) as typeof harness.runtimeHost.session;
	Object.defineProperties(minimal, {
		externalAdmission: { value: undefined, configurable: true },
		ownedActivity: { value: undefined, configurable: true },
	});
	expect(buildRpcSessionState(minimal).quiescence).toMatchObject({
		version: 1,
		quiet: true,
		blockers: [],
	});
});
