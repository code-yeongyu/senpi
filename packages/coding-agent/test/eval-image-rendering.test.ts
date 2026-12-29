import { ProcessTerminal, resetCapabilitiesCache, setCapabilities, TUI } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { ToolDefinition } from "../src/core/extensions/types.ts";
import { ToolExecutionComponent } from "../src/modes/interactive/components/tool-execution.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { type ImagePreview, ImagePreviewRenderer } from "../src/utils/image-resize.ts";

const ONE_PIXEL_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const STALE_ONE_PIXEL_PNG =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const TINY_JPEG =
	"/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRT/2wBDAQMEBAUEBQkFBQkUDQsNFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBT/wAARCAACAAIDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAGCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AD3VTB3/2Q==";
const INVALID_JPEG = Buffer.from("not-a-jpeg").toString("base64");

/** Holds the image worker's next preview until `finish`; `asked` settles when the worker is asked for it. */
function heldPreview() {
	let finish: (preview: ImagePreview | null) => void = () => {};
	let started: () => void = () => {};
	const asked = new Promise<void>((resolve) => {
		started = resolve;
	});
	const preview = new Promise<ImagePreview | null>((resolve) => {
		finish = resolve;
	});
	const spy = vi.spyOn(ImagePreviewRenderer.prototype, "render").mockImplementationOnce(() => {
		started();
		return preview;
	});
	return { asked, finish, restore: () => spy.mockRestore() };
}

/** Everything a settled preview started has run once this settles. */
const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("eval renderer image integration", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetCapabilitiesCache();
	});

	it("Given an image-capable terminal when a custom result renders then its context exposes the image protocol", () => {
		// Given
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		let observedImageProtocol: unknown;
		const toolDefinition: ToolDefinition = {
			name: "image_context_qa",
			label: "image_context_qa",
			description: "renderer image capability context test",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
			renderResult: (_result, _options, _theme, context) => {
				observedImageProtocol = Reflect.get(context, "imageProtocol");
				return { render: () => ["custom result"], invalidate: () => {} };
			},
		};
		const component = new ToolExecutionComponent(
			"image_context_qa",
			"eval-image",
			{},
			{ showImages: true },
			toolDefinition,
			new TUI(new ProcessTerminal()),
			process.cwd(),
		);
		component.updateResult({
			content: [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }],
			details: { language: "js", durationMs: 1, toolCalls: [], truncated: false },
			isError: false,
		});

		// When
		const rendered = component.render(80).join("\n");

		// Then
		expect(observedImageProtocol).toBe("kitty");
		expect(rendered).toContain("\x1b_G");
	});

	it("Given Kitty when a valid JPEG conversion completes then the rows held for it show the native image", async () => {
		// Given
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const toolDefinition: ToolDefinition = {
			name: "image_conversion_qa",
			label: "image_conversion_qa",
			description: "renderer image conversion transition test",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
			renderResult: () => ({ render: () => ["custom result"], invalidate: () => {} }),
		};
		const component = new ToolExecutionComponent(
			"image_conversion_qa",
			"eval-image-conversion",
			{},
			{ showImages: true },
			toolDefinition,
			new TUI(new ProcessTerminal()),
			process.cwd(),
		);
		component.updateResult({
			content: [{ type: "image", data: TINY_JPEG, mimeType: "image/jpeg" }],
			details: { language: "js", durationMs: 1, toolCalls: [], truncated: false },
			isError: false,
		});
		// Its size is in its header, so its rows are held under the loading label like a PNG's.
		const held = component.render(80);
		expect(held.join("\n")).toContain("[Image Loading...]");
		expect(held.join("\n")).not.toContain("[image: image/jpeg]");

		// When
		await vi.waitFor(
			() => {
				const rendered = component.render(80);
				expect(rendered.join("\n")).toContain("\x1b_G");
				expect(rendered.join("\n")).not.toContain("[Image Loading...]");
				expect(rendered).toHaveLength(held.length);
			},
			{ timeout: 3000, interval: 10 },
		);
	});

	it("Given Kitty when a custom renderer returns an invalid JPEG then the host renders an image fallback", () => {
		// Given
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const toolDefinition: ToolDefinition = {
			name: "image_fallback_qa",
			label: "image_fallback_qa",
			description: "renderer image fallback test",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
			renderResult: () => ({ render: () => ["custom result"], invalidate: () => {} }),
		};
		const component = new ToolExecutionComponent(
			"image_fallback_qa",
			"eval-image-fallback",
			{},
			{ showImages: true },
			toolDefinition,
			new TUI(new ProcessTerminal()),
			process.cwd(),
		);
		component.updateResult({
			content: [{ type: "image", data: INVALID_JPEG, mimeType: "image/jpeg" }],
			details: { language: "js", durationMs: 1, toolCalls: [], truncated: false },
			isError: false,
		});

		// When
		const rendered = component.render(80).join("\n");

		// Then
		expect(rendered).toContain("[image: image/jpeg]");
		expect(rendered).not.toContain("\x1b_G");
	});

	it("Given a completed JPEG conversion at index 0 when an invalid JPEG replaces it then the fallback replaces the stale Kitty image", async () => {
		// Given
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const tui = new TUI(new ProcessTerminal());
		const converted = new Promise<void>((resolve) => {
			vi.spyOn(tui, "requestRender").mockImplementation(() => resolve());
		});
		const toolDefinition: ToolDefinition = {
			name: "image_replacement_qa",
			label: "image_replacement_qa",
			description: "renderer stale converted image replacement test",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
			renderResult: () => ({ render: () => ["custom result"], invalidate: () => {} }),
		};
		const component = new ToolExecutionComponent(
			"image_replacement_qa",
			"eval-image-replacement",
			{},
			{ showImages: true },
			toolDefinition,
			tui,
			process.cwd(),
		);
		component.updateResult({
			content: [{ type: "image", data: TINY_JPEG, mimeType: "image/jpeg" }],
			details: { language: "js", durationMs: 1, toolCalls: [], truncated: false },
			isError: false,
		});
		await converted;
		expect(component.render(80).join("\n")).toContain("\x1b_G");

		// When
		component.updateResult({
			content: [{ type: "image", data: INVALID_JPEG, mimeType: "image/jpeg" }],
			details: { language: "js", durationMs: 2, toolCalls: [], truncated: false },
			isError: false,
		});
		const rendered = component.render(80).join("\n");

		// Then
		expect({
			hasFallback: rendered.includes("[image: image/jpeg]"),
			hasKittyPayload: rendered.includes("\x1b_G"),
		}).toEqual({ hasFallback: true, hasKittyPayload: false });
	});

	it("Given a deferred JPEG conversion when a final PNG replaces it then the stale callback cannot overwrite the final image", async () => {
		// Given
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const firstConversion = heldPreview();
		const toolDefinition: ToolDefinition = {
			name: "image_callback_qa",
			label: "image_callback_qa",
			description: "renderer stale conversion callback test",
			parameters: Type.Object({}),
			execute: async () => ({ content: [], details: undefined }),
			renderResult: () => ({ render: () => ["custom result"], invalidate: () => {} }),
		};
		const component = new ToolExecutionComponent(
			"image_callback_qa",
			"eval-image-callback",
			{},
			{ showImages: true },
			toolDefinition,
			new TUI(new ProcessTerminal()),
			process.cwd(),
		);
		component.updateResult({
			content: [{ type: "image", data: TINY_JPEG, mimeType: "image/jpeg" }],
			details: { language: "js", durationMs: 1, toolCalls: [], truncated: false },
			isError: false,
		});
		await firstConversion.asked;
		component.updateResult({
			content: [{ type: "image", data: ONE_PIXEL_PNG, mimeType: "image/png" }],
			details: { language: "js", durationMs: 2, toolCalls: [], truncated: false },
			isError: false,
		});
		expect(component.render(80).join("\n")).toContain(ONE_PIXEL_PNG);

		// When
		firstConversion.finish({ png: Buffer.from(STALE_ONE_PIXEL_PNG, "base64"), width: 1, height: 1 });
		await settled();
		const rendered = component.render(80).join("\n");

		// Then
		expect({
			hasFinalPayload: rendered.includes(ONE_PIXEL_PNG),
			hasStalePayload: rendered.includes(STALE_ONE_PIXEL_PNG),
		}).toEqual({ hasFinalPayload: true, hasStalePayload: false });
	});
});
