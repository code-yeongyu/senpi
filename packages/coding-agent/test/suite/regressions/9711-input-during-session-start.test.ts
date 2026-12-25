// senpi#9711: session_start handlers ran without giving the event loop a turn, so a key pressed while they ran waited
// for all of them.
import { tmpdir } from "node:os";
import { afterEach, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { createEventBus } from "../../../src/core/event-bus.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../../src/core/extensions/loader.ts";
import { ExtensionRunner } from "../../../src/core/extensions/runner.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";
import { createInMemoryModelRegistry } from "../../model-runtime-test-utils.ts";

afterEach(() => vi.restoreAllMocks());

it("handles input that arrives while session_start handlers run before the last of them, in the same handler order", async () => {
	// Given: a clock only the handlers move, and three extensions whose handlers each take longer than one slice.
	let now = 0;
	vi.spyOn(performance, "now").mockImplementation(() => now);
	const log: string[] = [];
	const runtime = createExtensionRuntime();
	const eventBus = createEventBus();
	const cwd = tmpdir();
	const extensions = [];
	for (const name of ["first", "second", "last"]) {
		extensions.push(
			await loadExtensionFromFactory(
				(pi) => {
					pi.on("session_start", () => {
						// The event loop delivers a key press as a turn of its own.
						if (name === "first") setImmediate(() => log.push("key"));
						now += 1_000;
						log.push(name);
					});
				},
				cwd,
				eventBus,
				runtime,
				`<${name}>`,
			),
		);
	}
	const registry = await createInMemoryModelRegistry(AuthStorage.inMemory());
	const runner = new ExtensionRunner(extensions, runtime, cwd, SessionManager.inMemory(cwd), registry);

	// When
	await runner.emit({ type: "session_start", reason: "startup" });

	// Then
	expect(log).toEqual(["first", "key", "second", "last"]);
});
