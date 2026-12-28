// ScrollView boundaries: the primary flag, leaving auto feedback, and scrollToStart with no change on a fitting view.
import assert from "node:assert";
import { describe, it } from "node:test";
import { ScrollView } from "../src/components/scroll-view.ts";
import { Text } from "../src/components/text.ts";

describe("ScrollView boundaries", () => {
	it("reports the primary option it was built with", () => {
		assert.strictEqual(new ScrollView(new Text("x", 0, 0), { primary: true }).primary, true);
		assert.strictEqual(new ScrollView(new Text("x", 0, 0)).primary, false);
	});

	it("forgets a visible transient scrollbar when the scrollbar mode leaves auto", () => {
		const view = new ScrollView(new Text("1\n2\n3\n4\n5\n6", 0, 0), {
			scrollbar: "auto",
			scrollbarHideDelayMs: 10,
		});
		view.updateLayout(6, 3, () => {});
		view.scrollBy(1);
		assert.strictEqual(view.isScrollbarVisible, true);

		view.setScrollbar("hidden");
		view.setScrollbar("auto");

		assert.strictEqual(view.isScrollbarVisible, false);
	});

	it("does not ask for a render when scrollToStart changes nothing on a fitting view", () => {
		let renders = 0;
		const view = new ScrollView(new Text("1\n2", 0, 0));
		view.updateLayout(2, 5, () => {
			renders += 1;
		});

		view.scrollToStart();

		assert.strictEqual(renders, 0);
	});
});
