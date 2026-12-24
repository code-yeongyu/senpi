import { describe, expect, it } from "vitest";
import {
	SessionRegistry,
	SessionRegistryCapacityError,
	type SessionRegistrySession,
	sessionIdPrefix,
	type TrackedDetachedChild,
} from "../src/registry.ts";

class MockTerminalSession implements SessionRegistrySession {
	readonly command: string;
	private exitHandler: (() => void) | null = null;
	private stopped = false;
	private exitedFlag = false;
	private readonly detachedChildren: readonly TrackedDetachedChild[];

	constructor(command: string, detachedChildren: readonly TrackedDetachedChild[] = []) {
		this.command = command;
		this.detachedChildren = detachedChildren;
	}

	get isExited(): boolean {
		return this.exitedFlag;
	}

	get stopCount(): number {
		return this.stopped ? 1 : 0;
	}

	stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		this.exit();
	}

	onExit(handler: () => void): () => void {
		this.exitHandler = handler;
		return () => {
			if (this.exitHandler === handler) this.exitHandler = null;
		};
	}

	getTrackedDetachedChildren(): readonly TrackedDetachedChild[] {
		return this.detachedChildren;
	}

	exit(): void {
		if (this.exitedFlag) return;
		this.exitedFlag = true;
		this.exitHandler?.();
	}
}

/** An exited session whose leftover stop ends only when the test releases it. */
class HeldCleanupSession extends MockTerminalSession {
	leftoverStops = 0;
	readonly leftoverAsked = Promise.withResolvers<void>();
	readonly released = Promise.withResolvers<void>();

	stopLeftover(): Promise<void> {
		this.leftoverStops += 1;
		this.leftoverAsked.resolve();
		return this.released.promise;
	}
}

/** A registry at its cap whose every slot holds an exited session with a held cleanup. */
async function registryOfHeldExits(maxSessions: number) {
	const registry = new SessionRegistry<MockTerminalSession>({
		maxSessions,
		createSession: ({ command }) => new MockTerminalSession(command),
	});
	const held = Array.from({ length: maxSessions }, () => new HeldCleanupSession("bash"));
	for (const session of held) {
		await registry.create({ session });
		session.exit();
	}
	return { registry, held };
}

describe("SessionRegistry", () => {
	it("uses bash_N ids and prunes least-recently-used exited sessions at the default cap", async () => {
		const created: MockTerminalSession[] = [];
		const registry = new SessionRegistry<MockTerminalSession>({
			createSession({ command }) {
				const session = new MockTerminalSession(command);
				created.push(session);
				return session;
			},
		});

		const entries = [];
		for (let index = 0; index < 32; index += 1) {
			entries.push(await registry.create({ command: "bash" }));
		}
		for (let index = 0; index < 9; index += 1) {
			created[index]?.exit();
		}
		registry.get("bash_1");

		for (let index = 0; index < 8; index += 1) {
			await registry.create({ command: "bash" });
		}

		expect(entries[0]?.id).toBe("bash_1");
		expect(registry.size).toBe(32);
		expect(registry.get("bash_1")).toBe(entries[0]);
		expect(registry.get("bash_2")).toBeNull();
		expect(registry.get("bash_10")).toBe(entries[9]);
		expect(registry.list().filter((entry) => entry.session.isExited)).toHaveLength(1);
		const listed = registry.list();
		expect(listed[listed.length - 1]?.id).toBe("bash_40");
	});

	it("rejects creation at the cap when every session is live", async () => {
		let createCalls = 0;
		const registry = new SessionRegistry<MockTerminalSession>({
			maxSessions: 2,
			createSession({ command }) {
				createCalls += 1;
				return new MockTerminalSession(command);
			},
		});

		await registry.create({ command: "bash" });
		await registry.create({ command: "bash" });
		await expect(registry.create({ command: "bash" })).rejects.toBeInstanceOf(SessionRegistryCapacityError);

		expect(createCalls).toBe(2);
		expect(registry.size).toBe(2);
	});

	it("reserves capacity before concurrent session factories settle", async () => {
		let releaseFirst: () => void = () => {
			throw new Error("first factory was not invoked");
		};
		let createCalls = 0;
		const registry = new SessionRegistry<MockTerminalSession>({
			maxSessions: 1,
			createSession({ command }) {
				createCalls += 1;
				return new Promise<MockTerminalSession>((resolve) => {
					releaseFirst = () => resolve(new MockTerminalSession(command));
				});
			},
		});

		const first = registry.create({ command: "bash" });
		const second = registry.create({ command: "bash" });
		await expect(second).rejects.toBeInstanceOf(SessionRegistryCapacityError);
		expect(createCalls).toBe(1);
		releaseFirst();
		await expect(first).resolves.toMatchObject({ id: "bash_1" });
		await registry.teardown();
	});

	it("makes room for every concurrent create that replaces an exited session", async () => {
		const registry = new SessionRegistry<MockTerminalSession>({
			maxSessions: 3,
			createSession: ({ command }) => new MockTerminalSession(command),
		});
		for (let index = 0; index < 3; index += 1) (await registry.create({ command: "bash" })).session.exit();

		const created = await Promise.all([1, 2, 3].map(() => registry.create({ command: "bash" })));

		expect(created.map(({ id }) => id)).toEqual(["bash_4", "bash_5", "bash_6"]);
		expect(registry.size).toBe(3);
		await expect(registry.create({ command: "bash" })).rejects.toBeInstanceOf(SessionRegistryCapacityError);
		await registry.teardown();
	});

	it("stops the leftovers of an evicted session once when creates and a sweep want its slot together", async () => {
		const { registry, held } = await registryOfHeldExits(2);

		const creates = [registry.create({ command: "bash" }), registry.create({ command: "bash" })];
		const sweep = registry.sweepExited({ remove: true });
		for (const session of held) session.released.resolve();

		await Promise.all([...creates, sweep]);
		expect(held.map((session) => session.leftoverStops)).toEqual([1, 1]);
		expect(registry.size).toBe(2);
		await registry.teardown();
	});

	it("lets each concurrent create clear its own slot and waits for the slower cleanup", async () => {
		const { registry, held } = await registryOfHeldExits(2);
		const [slow, fast] = held as [HeldCleanupSession, HeldCleanupSession];

		const creates = Promise.all([registry.create({ command: "bash" }), registry.create({ command: "bash" })]);
		await Promise.all([slow.leftoverAsked.promise, fast.leftoverAsked.promise]);
		fast.released.resolve();
		await fast.released.promise;
		slow.released.resolve();

		expect((await creates).map(({ id }) => id).sort()).toEqual(["bash_3", "bash_4"]);
		expect(registry.size).toBe(2);
		await registry.teardown();
	});

	it("keeps a slot another eviction is about to free instead of evicting one more session", async () => {
		const { registry, held } = await registryOfHeldExits(3);
		const [first, second, third] = held as [HeldCleanupSession, HeldCleanupSession, HeldCleanupSession];

		const creates = Promise.all([registry.create({ command: "bash" }), registry.create({ command: "bash" })]);
		await Promise.all([first.leftoverAsked.promise, second.leftoverAsked.promise]);
		second.released.resolve();
		await second.released.promise;
		first.released.resolve();

		await creates;
		expect(third.leftoverStops).toBe(0);
		expect(registry.get("bash_3")).not.toBeNull();
		third.released.resolve();
		await registry.teardown();
	});

	it("refuses only the creates that live sessions leave no slot for", async () => {
		const registry = new SessionRegistry<MockTerminalSession>({
			maxSessions: 4,
			createSession: ({ command }) => new MockTerminalSession(command),
		});
		const before = await Promise.all([1, 2, 3, 4].map(() => registry.create({ command: "bash" })));
		before[0]?.session.exit();
		before[2]?.session.exit();

		const results = await Promise.allSettled([1, 2, 3].map(() => registry.create({ command: "bash" })));

		expect(results.map(({ status }) => status)).toEqual(["fulfilled", "fulfilled", "rejected"]);
		expect((results[2] as PromiseRejectedResult).reason).toBeInstanceOf(SessionRegistryCapacityError);
		expect([registry.get("bash_2")?.state, registry.get("bash_4")?.state]).toEqual(["live", "live"]);
		await registry.teardown();
	});

	it("tries the cleanup of a slot again after it failed once", async () => {
		const session = new MockTerminalSession("bash");
		let attempts = 0;
		Object.assign(session, {
			stopLeftover: async () => {
				attempts += 1;
				if (attempts === 1) throw new Error("cleanup failed");
			},
		});
		const registry = new SessionRegistry<MockTerminalSession>({
			maxSessions: 1,
			createSession: ({ command }) => new MockTerminalSession(command),
		});
		await registry.create({ session });
		session.exit();

		await expect(registry.create({ command: "bash" })).rejects.toThrow("cleanup failed");
		await expect(registry.create({ command: "bash" })).resolves.toMatchObject({ id: "bash_2" });
		expect(attempts).toBe(2);
		await registry.teardown();
	});

	it("stops all sessions and tracked detached children idempotently", async () => {
		const killed: string[] = [];
		const registry = new SessionRegistry<MockTerminalSession>({
			// Pin the platform so the detached-child kill target is deterministic
			// regardless of the host OS: POSIX kills the negated process group
			// (-201), while win32 has no process groups and kills the raw pid.
			platform: "linux",
			// Escalate without waiting: these children never report an exit, so the
			// SIGKILL follow-up is the assertion, not the grace timing.
			detachedExitGraceMs: 0,
			createSession({ command }) {
				return new MockTerminalSession(command, [
					{
						pid: 101,
						processGroupId: 201,
					},
				]);
			},
			killProcess(target, signal) {
				killed.push(`${target}:${signal}`);
			},
		});
		const first = await registry.create({ command: "bash" });
		const second = await registry.create({ command: "bash" });

		await registry.stopAll();
		await registry.stopAll();

		expect(first.session.stopCount).toBe(1);
		expect(second.session.stopCount).toBe(1);
		expect([...killed].sort()).toEqual(["-201:SIGKILL", "-201:SIGKILL", "-201:SIGTERM", "-201:SIGTERM"]);
		expect(registry.list().every((entry) => entry.state === "exited")).toBe(true);
	});

	it("keeps a stopped-but-live session in stopping state until exit is observed", async () => {
		class SlowStopSession implements SessionRegistrySession {
			readonly command = "bash";
			private stopped = false;
			private exitedFlag = false;

			get isExited(): boolean {
				return this.exitedFlag;
			}

			get stopCalled(): boolean {
				return this.stopped;
			}

			stop(): void {
				this.stopped = true;
			}

			exit(): void {
				this.exitedFlag = true;
			}
		}
		const session = new SlowStopSession();
		const registry = new SessionRegistry<SlowStopSession>({
			initialSessions: [{ id: "bash_1", session, command: "bash" }],
		});

		await registry.stop("bash_1");
		const stopping = registry.get("bash_1");
		const stoppingState = stopping?.state;
		const stoppingExitedAt = stopping?.exitedAt;
		session.exit();
		const exited = registry.get("bash_1");

		expect(session.stopCalled).toBe(true);
		expect(stoppingState).toBe("stopping");
		expect(stoppingExitedAt).toBeNull();
		expect(exited?.state).toBe("exited");
		expect(exited?.exitedAt).not.toBeNull();
	});

	it("sweeps exited startup sessions and session-end detached children", async () => {
		const startupExited = new MockTerminalSession("bash", [{ pid: 301 }]);
		const startupLive = new MockTerminalSession("bash");
		startupExited.exit();
		const killed: string[] = [];
		const registry = new SessionRegistry<MockTerminalSession>({
			initialSessions: [
				{ id: "bash_1", session: startupExited, command: "bash" },
				{ id: "bash_2", session: startupLive, command: "bash" },
			],
			detachedExitGraceMs: 0,
			killProcess(target, signal) {
				killed.push(`${target}:${signal}`);
			},
		});

		await registry.sweepExited({ remove: true });

		expect(registry.get("bash_1")).toBeNull();
		expect(registry.get("bash_2")?.session).toBe(startupLive);
		expect(killed).toEqual(["301:SIGTERM", "301:SIGKILL"]);

		const child: TrackedDetachedChild = { pid: 302 };
		const ended = await registry.create({
			command: "bash",
			session: new MockTerminalSession("bash", [child]),
		});

		ended.session.exit();
		await registry.sweepExited();

		expect(registry.get(ended.id)?.state).toBe("exited");
		expect(killed).toEqual(["301:SIGTERM", "301:SIGKILL", "302:SIGTERM", "302:SIGKILL"]);
	});

	it("preserves `this` when stopping a session whose waitExit is a class method", async () => {
		// Regression: the registry must invoke waitExit via the session object, not a detached
		// reference, or class-based sessions (e.g. pi-pty TerminalSession) crash on `this`.
		class ThisBoundSession implements SessionRegistrySession {
			readonly command = "bash";
			private stopped = false;
			private exitHandler: (() => void) | null = null;
			get isExited(): boolean {
				return this.stopped;
			}
			stop(): void {
				this.stopped = true;
				this.exitHandler?.();
			}
			waitExit(): Promise<void> {
				// Touching `this` throws a TypeError if called unbound.
				if (this.stopped) return Promise.resolve();
				return Promise.resolve();
			}
			onExit(handler: () => void): () => void {
				this.exitHandler = handler;
				return () => {
					this.exitHandler = null;
				};
			}
		}

		const registry = new SessionRegistry<ThisBoundSession>();
		const entry = await registry.create({ command: "bash", session: new ThisBoundSession() });
		await expect(registry.stop(entry.id)).resolves.toBe(true);
		expect(registry.get(entry.id)?.state).toBe("exited");
	});
});

describe("sessionIdPrefix", () => {
	it("derives 'bash' from POSIX and Windows shell paths alike", () => {
		expect(sessionIdPrefix("/bin/bash")).toBe("bash");
		// Windows shell paths carry a `.exe` extension and backslash separators; the
		// prefix must still collapse to `bash` so ids stay `bash_N` cross-platform.
		expect(sessionIdPrefix("C:\\Program Files\\Git\\bin\\bash.exe")).toBe("bash");
	});

	it("strips executable extensions for other Windows shells", () => {
		expect(sessionIdPrefix("C:\\Windows\\System32\\cmd.exe")).toBe("cmd");
		expect(sessionIdPrefix("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")).toBe("powershell");
		expect(sessionIdPrefix("pwsh.exe")).toBe("pwsh");
	});
});

class HeldOpenSession implements SessionRegistrySession {
	readonly command = "bash";
	stopCalls = 0;

	get isExited(): boolean {
		return false;
	}

	stop(): void {
		this.stopCalls += 1;
	}

	waitExit(): Promise<unknown> {
		return new Promise(() => {});
	}
}

async function resolvesWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const watchdog = setTimeout(() => reject(new Error(`${label} hung past ${ms}ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(watchdog);
				resolve(value);
			},
			(error: unknown) => {
				clearTimeout(watchdog);
				reject(error);
			},
		);
	});
}

describe("SessionRegistry stop grace", () => {
	it("stop resolves within the grace when a killed session never reports exit", async () => {
		const registry = new SessionRegistry({ stopExitGraceMs: 100 });
		const session = new HeldOpenSession();
		const entry = await registry.create({ session });

		await expect(resolvesWithin(registry.stop(entry.id), 3000, "stop")).resolves.toBe(true);
		expect(session.stopCalls).toBe(1);
		expect(registry.get(entry.id)?.state).toBe("stopping");
	});

	it("teardown resolves while a killed session still holds its PTY open", async () => {
		const registry = new SessionRegistry({ stopExitGraceMs: 100 });
		await registry.create({ session: new HeldOpenSession() });

		await expect(resolvesWithin(registry.teardown(), 3000, "teardown")).resolves.toBeUndefined();
		expect(registry.size).toBe(0);
	});
});
