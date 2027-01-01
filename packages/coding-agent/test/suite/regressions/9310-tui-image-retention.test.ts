import { boundedCacheTotals, getCapabilities, setCapabilities } from "@earendil-works/pi-tui";
import { afterEach, describe, expect, it } from "vitest";
import { ToolExecutionImages } from "../../../src/modes/interactive/components/tool-execution-images.ts";

// senpi#9310: a card's images must not stay in memory past the card. The Image components and their cached lines exist
// only while the card renders.

describe("senpi#9310 ToolExecutionImages bounded retention and dispose cleanup", () => {
	const previousCaps = getCapabilities();

	afterEach(() => {
		setCapabilities(previousCaps);
	});

	it("clears result, children, and rendered image cache entries on dispose()", () => {
		setCapabilities({ ...previousCaps, images: "kitty", trueColor: true, hyperlinks: false });
		const card = new ToolExecutionImages(() => {});
		const data = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
		card.updateResult({
			content: [{ type: "image", mimeType: "image/png", data }],
			details: undefined,
			isError: false,
		});
		const lines = card.render(100);
		expect(lines.join("")).toContain("\x1b_G");

		card.dispose();
		expect(card.children.length).toBe(0);
		const imgCache = boundedCacheTotals().find((entry) => entry.name === "image.rendered-lines");
		expect(imgCache?.entries ?? 0).toBe(0);
	});
});
