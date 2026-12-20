import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, expect, it } from "vitest";
import { createRuntimeFixture } from "../agent-session-runtime-support.ts";

const cleanups: Array<() => Promise<void> | void> = [];
const createRuntimeForTest = createRuntimeFixture(cleanups);

afterEach(async () => {
	while (cleanups.length > 0) await cleanups.pop()?.();
});

// Retention contract: a session the runtime replaced (/new, /resume, fork) is collectable once the
// replacement is live; holding it would pin its whole transcript for as long as the next one runs.
it("releases every replaced session once its replacement is live", async () => {
	const { runtime } = await createRuntimeForTest(() => {});
	const replaced: WeakRef<object>[] = [];
	for (let i = 0; i < 3; i++) {
		replaced.push(new WeakRef(runtime.session));
		expect((await runtime.newSession()).cancelled).toBe(false);
		await runtime.session.bindExtensions({});
	}
	// WeakRef targets are kept alive through the job that created the reference.
	await new Promise<void>((resolve) => setImmediate(resolve));
	setFlagsFromString("--expose-gc");
	runInNewContext("gc")();
	expect(replaced.filter((ref) => ref.deref() !== undefined)).toHaveLength(0);
});
