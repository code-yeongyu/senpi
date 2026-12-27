import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MissingSessionCwdError } from "../../src/core/session-cwd.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type {
	ExtensionAPI,
	ExtensionEvent,
	SessionBeforeForkEvent,
	SessionBeforeSwitchEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	SessionSwitchFailedEvent,
} from "../../src/index.ts";
import { createRuntimeFixture } from "./agent-session-runtime-support.ts";

function defined<T>(value: T | undefined, what: string): T {
	if (value === undefined) throw new Error(`${what} is undefined`);
	return value;
}

type RecordedSessionEvent =
	| SessionBeforeSwitchEvent
	| SessionBeforeForkEvent
	| SessionShutdownEvent
	| SessionStartEvent;

describe("AgentSessionRuntime session lifecycle events", () => {
	const cleanups: Array<() => Promise<void> | void> = [];
	const createRuntimeForTest = createRuntimeFixture(cleanups);

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	it("emits session_before_switch and session_start for new and resume flows", async () => {
		const events: RecordedSessionEvent[] = [];
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		expect(events).toEqual([{ type: "session_start", reason: "startup" }]);
		events.length = 0;

		await runtime.session.prompt("hello");
		const originalSessionFile = runtime.session.sessionFile;
		const originalSession = runtime.session;

		const newSessionResult = await runtime.newSession();
		expect(newSessionResult.cancelled).toBe(false);
		await runtime.session.bindExtensions({});
		expect(runtime.session).not.toBe(originalSession);
		expect(runtime.session.messages).toEqual([]);
		const secondSessionFile = runtime.session.sessionFile;
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "new", targetSessionFile: undefined },
			// The host hands each session_shutdown handler its own budget signal.
			{
				type: "session_shutdown",
				reason: "new",
				targetSessionFile: secondSessionFile,
				signal: expect.any(AbortSignal),
			},
			{ type: "session_start", reason: "new", previousSessionFile: originalSessionFile },
		]);

		events.length = 0;

		const switchResult = await runtime.switchSession(defined(originalSessionFile, "original session file"));
		expect(switchResult.cancelled).toBe(false);
		await runtime.session.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "resume", targetSessionFile: originalSessionFile },
			{
				type: "session_shutdown",
				reason: "resume",
				targetSessionFile: originalSessionFile,
				signal: expect.any(AbortSignal),
			},
			{ type: "session_start", reason: "resume", previousSessionFile: secondSessionFile },
		]);
	});

	it("honors session_before_switch cancellation for new and resume", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelReason: "new" | "resume" | undefined;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", (event) => {
				events.push(event);
				if (event.reason === cancelReason) {
					return { cancel: true };
				}
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		expect(events).toEqual([{ type: "session_start", reason: "startup" }]);
		events.length = 0;

		await runtime.session.prompt("hello");
		const originalSessionFile = runtime.session.sessionFile;

		cancelReason = "new";
		const newResult = await runtime.newSession();
		expect(newResult.cancelled).toBe(true);
		expect(runtime.session.sessionFile).toBe(originalSessionFile);
		// A cancelled switch emits only the before event: no shutdown and no new session_start.
		expect(events).toEqual([{ type: "session_before_switch", reason: "new", targetSessionFile: undefined }]);

		events.length = 0;
		const otherDir = join(tmpdir(), `pi-runtime-other-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(otherDir, { recursive: true });
		const otherSession = SessionManager.create(otherDir);
		otherSession.appendMessage({ role: "user", content: [{ type: "text", text: "other" }], timestamp: Date.now() });
		const otherSessionFile = otherSession.getSessionFile();
		cancelReason = "resume";
		const resumeResult = await runtime.switchSession(defined(otherSessionFile, "other session file"));
		expect(resumeResult.cancelled).toBe(true);
		expect(runtime.session.sessionFile).toBe(originalSessionFile);
		expect(events).toEqual([
			{ type: "session_before_switch", reason: "resume", targetSessionFile: otherSessionFile },
		]);
	});

	it("closes an announced switch that leaves the session in place, once, on that session (senpi#9725)", async () => {
		const events: ExtensionEvent["type"][] = [];
		const closed: SessionSwitchFailedEvent[] = [];
		let refuse = false;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", () => ({ cancel: refuse }));
			pi.on("session_shutdown", (event) => void events.push(event.type));
			pi.on("session_start", (event) => void events.push(event.type));
			pi.on("session_switch_failed", (event) => {
				events.push(event.type);
				closed.push(event);
			});
		});
		await runtime.session.prompt("hello");
		events.length = 0;
		const goneDir = join(tmpdir(), `pi-runtime-gone-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		mkdirSync(goneDir, { recursive: true });
		const gone = SessionManager.create(goneDir, runtime.session.sessionManager.getSessionDir());
		gone.appendMessage({ role: "user", content: "other", timestamp: 1 });
		const goneFile = defined(gone.getSessionFile(), "other session file");

		// A handler refuses it.
		refuse = true;
		expect(await runtime.newSession()).toEqual({ cancelled: true });
		expect(await runtime.switchSession(goneFile)).toEqual({ cancelled: true });
		// Its folder is missing, which shows only after every handler agreed.
		refuse = false;
		rmSync(goneDir, { recursive: true });
		await expect(runtime.switchSession(goneFile)).rejects.toThrow(MissingSessionCwdError);
		await expect(runtime.importFromJsonl(goneFile)).rejects.toThrow(MissingSessionCwdError);

		expect(closed).toEqual([
			{ type: "session_switch_failed", reason: "new", cancelled: true },
			{ type: "session_switch_failed", reason: "resume", targetSessionFile: goneFile, cancelled: true },
			...[1, 2].map(() => ({
				type: "session_switch_failed",
				reason: "resume",
				targetSessionFile: goneFile,
				cancelled: false,
				errorMessage: expect.stringContaining(goneDir),
			})),
		]);
		expect(events).toEqual(closed.map((event) => event.type));

		// A switch that happens is closed by the shutdown and the start, and by nothing else.
		events.length = 0;
		expect(await runtime.newSession()).toEqual({ cancelled: false });
		await runtime.session.bindExtensions({});
		expect(events).toEqual(["session_shutdown", "session_start"]);
	});

	it("closes a switch refused during a fork once that fork has failed too (senpi#9725)", async () => {
		const closed = Promise.withResolvers<SessionSwitchFailedEvent>();
		const onClosed = vi.fn(closed.resolve);
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_switch", () => ({ cancel: true }));
			pi.on("session_switch_failed", (event) => onClosed(event));
		});
		const forkHasItsTurn = Promise.withResolvers<void>();
		const entry = Promise.withResolvers<undefined>();
		vi.spyOn(runtime.session.sessionManager, "getEntry").mockImplementationOnce(() => {
			forkHasItsTurn.resolve();
			return entry.promise;
		});
		const forking = runtime.fork("no-such-entry");
		await forkHasItsTurn.promise;

		// The refusal answers at once: the fork may be waiting for the very handler this switch came from.
		expect(await runtime.newSession()).toEqual({ cancelled: true });
		expect(onClosed).not.toHaveBeenCalled();

		entry.resolve(undefined);
		await expect(forking).rejects.toThrow("Invalid entry ID for forking");
		expect(await closed.promise).toEqual({ type: "session_switch_failed", reason: "new", cancelled: true });
		expect(onClosed).toHaveBeenCalledOnce();
	});

	it("emits session_before_fork and session_start and honors cancellation", async () => {
		const events: RecordedSessionEvent[] = [];
		let cancelNextFork = false;
		const { runtime } = await createRuntimeForTest((pi: ExtensionAPI) => {
			pi.on("session_before_fork", (event) => {
				events.push(event);
				if (cancelNextFork) {
					cancelNextFork = false;
					return { cancel: true };
				}
			});
			pi.on("session_shutdown", (event) => {
				events.push(event);
			});
			pi.on("session_start", (event) => {
				events.push(event);
			});
		});

		events.length = 0;
		await runtime.session.prompt("hello");
		const userMessage = defined(
			(await runtime.session.getUserMessagesForForking())[0],
			"first forkable user message",
		);
		const previousSessionFile = runtime.session.sessionFile;

		const successResult = await runtime.fork(userMessage.entryId);
		expect(successResult.cancelled).toBe(false);
		expect(successResult.selectedText).toBe("hello");
		await runtime.session.bindExtensions({});
		expect(events).toEqual([
			{ type: "session_before_fork", entryId: userMessage.entryId, position: "before" },
			{
				type: "session_shutdown",
				reason: "fork",
				targetSessionFile: runtime.session.sessionFile,
				signal: expect.any(AbortSignal),
			},
			{ type: "session_start", reason: "fork", previousSessionFile },
		]);
		const sessionFileName = parse(defined(runtime.session.sessionFile, "forked session file")).name;
		expect(sessionFileName.endsWith(`_${runtime.session.sessionId}`)).toBe(true);

		events.length = 0;
		cancelNextFork = true;
		const cancelResult = await runtime.fork(userMessage.entryId);
		expect(cancelResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: userMessage.entryId, position: "before" }]);

		events.length = 0;
		cancelNextFork = true;
		const cancelAtResult = await runtime.fork("missing-entry", { position: "at" });
		expect(cancelAtResult).toEqual({ cancelled: true });
		expect(events).toEqual([{ type: "session_before_fork", entryId: "missing-entry", position: "at" }]);
	});

	it("runs beforeSessionInvalidate after session_shutdown and before rebindSession", async () => {
		const phases: string[] = [];
		const { runtime } = await createRuntimeForTest((pi) => {
			pi.on("session_shutdown", () => {
				phases.push("session_shutdown");
			});
		});
		const oldSession = runtime.session;
		runtime.setBeforeSessionInvalidate(() => {
			phases.push("beforeSessionInvalidate");
			expect(oldSession.extensionRunner.createContext().cwd).toBe(oldSession.sessionManager.getCwd());
		});
		runtime.setRebindSession(async () => {
			phases.push("rebindSession");
		});

		await runtime.newSession();

		expect(phases).toEqual(["session_shutdown", "beforeSessionInvalidate", "rebindSession"]);
		expect(() => oldSession.extensionRunner.createContext().cwd).toThrow(
			"This extension ctx is stale after session replacement or reload. Do not use a captured pi or command ctx after ctx.newSession(), ctx.fork(), ctx.switchSession(), or ctx.reload(). For newSession, fork, and switchSession, move post-replacement work into withSession and use the ctx passed to withSession. For reload, do not use the old ctx after await ctx.reload().",
		);
		runtime.setBeforeSessionInvalidate(undefined);
		runtime.setRebindSession(undefined);
	});

	it("runs onBeforeSessionReplace listeners on replacement only, beside beforeSessionInvalidate and never on dispose", async () => {
		// Given: two replace listeners and the single-slot invalidate hook interactive mode owns.
		const phases: string[] = [];
		const { runtime } = await createRuntimeForTest(() => {});
		runtime.setBeforeSessionInvalidate(() => phases.push("beforeSessionInvalidate"));
		const removeFirst = runtime.onBeforeSessionReplace(() => phases.push("replace:first"));
		runtime.onBeforeSessionReplace(() => phases.push("replace:second"));

		// When: two replacements (the first listener removed in between), then a dispose.
		await runtime.newSession();
		removeFirst();
		await runtime.newSession();
		phases.push("dispose");
		await runtime.dispose();

		// Then
		expect(phases).toEqual([
			"replace:first",
			"replace:second",
			"beforeSessionInvalidate",
			"replace:second",
			"beforeSessionInvalidate",
			"dispose",
			"beforeSessionInvalidate",
		]);
		runtime.setBeforeSessionInvalidate(undefined);
	});
});
