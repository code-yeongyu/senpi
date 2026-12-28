import assert from "node:assert/strict";
import { setImmediate as nextMacrotask } from "node:timers/promises";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { describe, it } from "node:test";
import { type Component, CompositeRevision } from "../src/index.ts";

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

function revisionedChild(revision: number): Component {
	return { render: () => [], invalidate: () => {}, getRenderRevision: () => revision };
}

describe("CompositeRevision", () => {
	it("moves the revision when the last child is removed", () => {
		const composite = new CompositeRevision();
		const before = composite.read([revisionedChild(1)]);

		const after = composite.read([]);

		assert.notEqual(after, before);
	});

	it("releases a removed child once the list is read empty", async () => {
		const composite = new CompositeRevision();
		const released = (() => {
			const child = revisionedChild(1);
			composite.read([child]);
			composite.read([]);
			return new WeakRef(child);
		})();

		await nextMacrotask();
		collectGarbage();

		assert.equal(released.deref(), undefined);
	});
});
