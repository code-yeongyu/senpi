import { crc32, deflateSync } from "node:zlib";
import {
	boundedCacheTotals,
	imageRows,
	imagesStayOff,
	type ProcessTerminal,
	resetCapabilitiesCache,
	setCapabilities,
	setCapabilityOverrides,
	setCellDimensions,
	Text,
	TUI,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getKittyImageMetadata } from "../../../tui/src/terminal-image.ts";
import { withBuiltInRenderers } from "../../src/core/tools/renderers/index.ts";
import { imagePreviewBox, keepImageAsPreview } from "../../src/modes/interactive/components/image-preview-store.ts";
import { ProgressiveTranscriptContainer } from "../../src/modes/interactive/components/progressive-transcript-container.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { ToolExecutionImages } from "../../src/modes/interactive/components/tool-execution-images.ts";
import type { ToolRenderers } from "../../src/modes/interactive/components/tool-execution-types.ts";
import { initTheme } from "../../src/modes/interactive/theme/theme.ts";
import { ImagePreviewRenderer, imagePreviewSize } from "../../src/utils/image-resize.ts";
import { loadPhoton } from "../../src/utils/photon.ts";

function pngChunk(type: string, body: Buffer): Buffer {
	const header = Buffer.alloc(8);
	header.writeUInt32BE(body.length, 0);
	header.write(type, 4, "ascii");
	const checksum = Buffer.alloc(4);
	checksum.writeUInt32BE(crc32(Buffer.concat([header.subarray(4), body])), 0);
	return Buffer.concat([header, body, checksum]);
}

/** An 8-bit grayscale PNG, each row a different shade, as base64. */
function png(width: number, height: number, shade = 0): string {
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = 8;
	const raw = Buffer.alloc((width + 1) * height);
	for (let row = 0; row < height; row++) {
		raw.fill((row + shade) % 256, row * (width + 1) + 1, (row + 1) * (width + 1));
	}
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		pngChunk("IHDR", ihdr),
		pngChunk("IDAT", deflateSync(raw)),
		pngChunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}

const imageResult = (...images: string[]) => ({
	content: images.map((data) => ({ type: "image" as const, data, mimeType: "image/png" })),
	isError: false,
});

/** The PNG a rendered card sends to a Kitty terminal: the payload of its chunks put together again. */
function transmittedPng(lines: readonly string[]): Buffer | undefined {
	const chunks = [...lines.join("").matchAll(/\x1b_G[^;]*;([^\x1b]*)\x1b\\/g)].map((match) => match[1] ?? "");
	return chunks.length === 0 ? undefined : Buffer.from(chunks.join(""), "base64");
}

const pixels = (image: Buffer | undefined) =>
	image === undefined ? undefined : { width: image.readUInt32BE(16), height: image.readUInt32BE(20) };

/** What a terminal's environment says of it: an xterm without an image protocol, then `set`. Detection starts over. */
function terminalEnvironment(set: Readonly<Record<string, string>>): void {
	const plain = { TERM: "xterm-256color", TERM_PROGRAM: "Apple_Terminal" };
	const unset = [
		"TMUX",
		"STY",
		"ZELLIJ",
		"HERDR_ENV",
		"KITTY_WINDOW_ID",
		"GHOSTTY_RESOURCES_DIR",
		"WEZTERM_PANE",
		"WARP_SESSION_ID",
		"WARP_TERMINAL_SESSION_UUID",
		"ITERM_SESSION_ID",
		"WT_SESSION",
		"TERMINAL_EMULATOR",
		"PI_IMAGE_PROTOCOL",
	];
	for (const name of unset) vi.stubEnv(name, "");
	for (const [name, value] of Object.entries({ ...plain, ...set })) vi.stubEnv(name, value);
	resetCapabilitiesCache();
}

/** `changed` settles when the images report their next asynchronous change. */
function watchedImages(): { images: ToolExecutionImages; changed: () => Promise<void> } {
	let settle: (() => void) | undefined;
	const images = new ToolExecutionImages(() => settle?.());
	return {
		images,
		changed: () =>
			new Promise<void>((resolve) => {
				settle = resolve;
			}),
	};
}

describe("the images of a tool card", () => {
	beforeAll(() => {
		initTheme("dark");
	});
	beforeEach(() => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 20 });
	});
	afterEach(() => {
		setCellDimensions({ widthPx: 9, heightPx: 18 });
		vi.unstubAllEnvs();
		setCapabilityOverrides({});
		resetCapabilitiesCache();
	});

	it("are sent at the size of their cells: a screenshot's rows are held, then filled by a preview no wider than its box", async () => {
		// Given: a card that receives a screenshot far larger than the 60 cells it is drawn in
		const { images, changed } = watchedImages();
		const original = png(2400, 1500);
		const ready = changed();
		images.updateResult(imageResult(original));

		// When: it renders before and after its preview is made
		const held = images.render(100);
		await ready;
		const shown = images.render(100);

		// Then: the rows it held, under a loading label, are the rows the picture takes, and the terminal gets 960 pixels
		// instead of 2400
		const labelled = (lines: readonly string[]) => lines.filter((line) => line.includes("[Image Loading...]")).length;
		expect(transmittedPng(held)).toBeUndefined();
		expect({ held: labelled(held), shown: labelled(shown) }).toEqual({ held: 1, shown: 0 });
		expect(shown).toHaveLength(held.length);
		expect(pixels(transmittedPng(shown))).toEqual({ width: 960, height: 600 });
		images.dispose();
	});

	it("come one card per interval in a DoriTerm pane, and never take painted rows back", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		vi.stubEnv("HC_TERMINAL_ID", "t1");
		const terminal = { start() {}, stop() {}, hideCursor() {}, showCursor() {}, setTitle() {}, write() {} };
		const tui = new TUI({ ...terminal, columns: 100, rows: 30 } as unknown as ProcessTerminal);
		const transcript = new ProgressiveTranscriptContainer({
			tailBudget: 60,
			warmChunkSize: 10,
			requestRender: () => {},
		});
		const card = (name: string) => new ToolExecutionComponent("custom_tool", name, {}, {}, undefined, tui, "/");
		const result = (name: string, shade: number) => {
			const image = imageResult(png(32, 32, shade));
			return { ...image, content: [{ type: "text" as const, text: name }, ...image.content] };
		};
		let painted: string[] = [];
		const paint = () => {
			tui.renderNow();
			return painted.join("\n").match(/card-\d|answer/g) ?? [];
		};
		const render = transcript.render.bind(transcript);
		vi.spyOn(transcript, "render").mockImplementation((width) => {
			painted = render(width);
			return painted;
		});
		const open = () => {
			const cards = [1, 2, 3].map((n) => {
				const child = card(`c${n}`);
				child.updateResult(result(`card-${n}`, n));
				transcript.addChild(child);
				return child;
			});
			transcript.addChild(new Text("answer", 0, 0));
			return cards;
		};
		tui.addChild(transcript);
		try {
			open();
			expect(paint()).toEqual(["card-1"]);
			expect(paint()).toEqual(["card-1"]);
			vi.advanceTimersByTime(17);
			expect(paint()).toEqual(["card-1", "card-2"]);
			vi.advanceTimersByTime(17);
			const all = ["card-1", "card-2", "card-3", "answer"];
			expect(paint()).toEqual(all);

			// A shown card with a new picture, and the transcript built again from the same pictures.
			transcript.clear();
			const [first] = open();
			expect(paint()).toEqual(all);
			first?.updateResult(result("card-1", 9));
			expect(paint()).toEqual(all);

			// Pictures that arrive for cards already on the screen.
			const late = [card("d1"), card("d2")];
			for (const child of late) transcript.addChild(child);
			transcript.addChild(new Text("answer", 0, 0));
			paint();
			late.forEach((child, index) => child.updateResult(result(`card-${index + 4}`, index + 20)));
			expect(paint()).toEqual([...all, "card-4", "card-5", "answer"]);
		} finally {
			transcript.clear();
			tui.stop();
			vi.unstubAllEnvs();
			vi.useRealTimers();
		}
	});

	// senpi#10187
	it("never hold back the text below them in a DoriTerm pane, and all reach it, scrolled away or not", () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		vi.stubEnv("HC_TERMINAL_ID", "t1");
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true, kittyUnicodePlaceholders: true });
		let sent = "";
		const write = (text: string) => {
			sent += text;
		};
		const terminal = { start() {}, stop() {}, hideCursor() {}, showCursor() {}, setTitle() {}, write };
		const tui = new TUI({ ...terminal, columns: 100, rows: 30 } as unknown as ProcessTerminal);
		const transcript = new ProgressiveTranscriptContainer({
			tailBudget: 400,
			warmChunkSize: 10,
			requestRender: () => {},
		});
		for (let n = 0; n < 100; n++) {
			const card = new ToolExecutionComponent("custom_tool", `p${n}`, {}, {}, undefined, tui, "/");
			// A few rows each, so the kept history holds them all.
			card.updateResult(imageResult(png(32, 4, 100 + n)));
			transcript.addChild(card);
		}
		transcript.addChild(new Text("the answer", 0, 0));
		tui.addChild(transcript);
		const uploads = () => [...sent.matchAll(/\x1b_Ga=T,[^;]*\bi=(\d+)/g)].map((match) => match[1]);
		/** The pictures whose cells are on the terminal: a cell's color names its picture. */
		const cells = () => new Set(sent.match(/\x1b\[38;2;\d+;\d+;\d+m(?=\u{10eeee})/gu));
		try {
			// The first frame has every card's cells and the answer, and one picture.
			tui.renderNow();
			expect(sent.includes("the answer")).toBe(true);
			expect(cells().size).toBe(100);
			expect(uploads()).toHaveLength(1);

			// Then one picture per interval, each sent once, though most of their rows have left the screen.
			for (let frame = 2; frame <= 100; frame++) {
				vi.advanceTimersByTime(17);
				tui.renderNow();
				expect(new Set(uploads()).size).toBe(frame);
			}
			expect(uploads()).toHaveLength(100);
			expect(sent.split("the answer")).toHaveLength(2);
		} finally {
			transcript.clear();
			tui.stop();
			vi.unstubAllEnvs();
			vi.useRealTimers();
		}
	});

	it.each(["png", "jpeg"] as const)(
		"are in the first frame a main screen paints of their card: %s",
		async (format) => {
			// Given: a running main-screen TUI that shows a card without a result yet
			const photon = await loadPhoton();
			if (!photon) throw new Error("Photon is required");
			const source = photon.PhotonImage.new_from_byteslice(Buffer.from(png(2400, 1500, 7), "base64"));
			const data = Buffer.from(format === "png" ? source.get_bytes() : source.get_bytes_jpeg(80)).toString("base64");
			source.free();
			let sent = "";
			let painted: (() => void) | undefined;
			const terminal = {
				start: () => {},
				stop: () => {},
				write: (text: string) => {
					sent += text;
					if (sent.includes("shot 1")) painted?.();
				},
				hideCursor: () => {},
				showCursor: () => {},
				setTitle: () => {},
				columns: 100,
				rows: 30,
				kittyProtocolActive: false,
			} as unknown as ProcessTerminal;
			const tui = new TUI(terminal);
			const card = new ToolExecutionComponent("custom_tool", "shot-card", {}, {}, undefined, tui, "/");
			tui.addChild(card);
			tui.start();
			try {
				// When: the result arrives
				const shown = new Promise<void>((resolve) => {
					painted = resolve;
				});
				card.updateResult({
					content: [
						{ type: "text", text: "shot 1" },
						{ type: "image", data, mimeType: `image/${format}` },
					],
					isError: false,
				});
				tui.requestRender();
				await shown;

				// Then: no frame showed the card without its picture, which came at the size of its cells
				expect(sent).not.toContain("[Image Loading...]");
				expect(pixels(transmittedPng([sent]))).toEqual({ width: 960, height: 600 });
			} finally {
				card.dispose();
				tui.stop();
			}
		},
	);

	it("make no preview on a terminal whose images stay off, and name the image if the user turns them on later", () => {
		// Given: images turned off by the setting, and a card that receives a screenshot that would have to be scaled
		setCapabilityOverrides({ images: null });
		let changes = 0;
		const images = new ToolExecutionImages(() => changes++);
		images.updateResult(imageResult(png(2400, 1500)));
		const without = images.render(100);

		// When: the setting is changed to a protocol
		setCapabilityOverrides({ images: "kitty" });
		const later = images.render(100);

		// Then: nothing was drawn, no preview is on its way (its rows would be held under the loading label), and the
		// image is named where its picture would be
		const text = later.map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim()).filter((line) => line !== "");
		expect(without).toEqual([]);
		expect(transmittedPng(later)).toBeUndefined();
		expect(later.some((line) => line.includes("[Image Loading...]"))).toBe(false);
		expect(text).toEqual(["[Image: [image/png] 2400x1500]"]);
		expect(changes).toBe(0);
		images.dispose();
	});

	it("draw a picture that arrives again once images are on, in place of the name it had", () => {
		// Given: a card that named a picture while images were turned off
		setCapabilityOverrides({ images: null });
		const { images } = watchedImages();
		const original = png(300, 200, 3);
		images.updateResult(imageResult(original));

		// When: images are on and the same result arrives again
		setCapabilityOverrides({ images: "kitty" });
		images.updateResult(imageResult(original));

		// Then
		expect(transmittedPng(images.render(100))?.toString("base64")).toBe(original);
		images.dispose();
	});

	it.each([
		["a tmux pane", { TMUX: "/tmp/tmux-501/default,1,0" }],
		["iTerm2, whose fullscreen sets images aside", { TERM_PROGRAM: "iTerm.app" }],
		["herdr, before the terminal answers its probe", { HERDR_ENV: "1" }],
	] as const)("make the preview where images are off only for now: %s", async (_name, environment) => {
		// Given: a terminal that draws no images at the moment a screenshot arrives
		terminalEnvironment(environment);
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const { images, changed } = watchedImages();
		const ready = changed();
		images.updateResult(imageResult(png(2400, 1500)));
		const without = images.render(100);
		await ready;

		// When: it draws them again
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		const later = images.render(100);

		// Then: the picture is there
		expect(without).toEqual([]);
		expect(pixels(transmittedPng(later))).toEqual({ width: 960, height: 600 });
		images.dispose();
	});

	it.each([
		["a terminal without an image protocol", {}, undefined, true],
		["the same inside tmux", { TMUX: "/tmp/tmux-501/default,1,0" }, undefined, false],
		["the same inside herdr", { HERDR_ENV: "1" }, undefined, false],
		["iTerm2 with its images set aside", { TERM_PROGRAM: "iTerm.app" }, null, false],
		[
			"tmux with images turned off by the environment",
			{ TMUX: "/tmp/tmux-501/default,1,0", PI_IMAGE_PROTOCOL: "none" },
			undefined,
			true,
		],
		["a terminal that draws images", { TERM_PROGRAM: "iTerm.app" }, "iterm2", false],
	] as const)(
		"stay off for the run only where nothing can turn them on: %s",
		(_name, environment, explicit, expected) => {
			terminalEnvironment(environment);
			if (explicit !== undefined) setCapabilities({ images: explicit, trueColor: true, hyperlinks: true });

			expect(imagesStayOff()).toBe(expected);
		},
	);

	it("show a picture that already fits its cells at once, byte for byte", () => {
		const { images } = watchedImages();
		const original = png(300, 200);
		images.updateResult(imageResult(original));

		expect(transmittedPng(images.render(100))?.toString("base64")).toBe(original);
		images.dispose();
	});

	it("hold no picture between two renders, and paint the same rows again", async () => {
		// Given: a card with a scaled screenshot and a small picture
		const { images, changed } = watchedImages();
		const ready = changed();
		images.updateResult(imageResult(png(2400, 1500, 7), png(300, 200, 7)));
		await ready;
		const cached = () => boundedCacheTotals().find((cache) => cache.name === "image.rendered-lines")?.entries ?? 0;
		const cachedBefore = cached();

		// When: it is painted twice
		const painted = images.render(100);
		const kept = { components: images.children.length, cachedLines: cached() - cachedBefore };
		const repainted = images.render(100);

		// Then: nothing of the first paint stayed with the card, and the second paint is the same
		expect(painted.filter((line) => line.includes("\x1b_G"))).toHaveLength(2);
		expect(kept).toEqual({ components: 0, cachedLines: 0 });
		expect(repainted).toStrictEqual(painted);
		images.dispose();
	});

	it("store an image shown as it is once, however often its card is built", () => {
		const data = png(16, 16, 77);
		const size = { widthPx: 16, heightPx: 16 };
		expect(keepImageAsPreview(data, size)).toBe(keepImageAsPreview(data, size));
	});

	it("leave the shown tail alone in a DoriTerm pane while the history above it is filled in", async () => {
		vi.stubEnv("HC_TERMINAL_ID", "t1");
		const terminal = { start() {}, stop() {}, hideCursor() {}, showCursor() {}, setTitle() {}, write() {} };
		const tui = new TUI({ ...terminal, columns: 100, rows: 30 } as unknown as ProcessTerminal);
		const filled = Promise.withResolvers<void>();
		const transcript = new ProgressiveTranscriptContainer({
			tailBudget: 5,
			warmChunkSize: 100,
			requestRender: () => filled.resolve(),
		});
		for (const shade of [101, 102]) {
			const card = new ToolExecutionComponent("custom_tool", `h${shade}`, {}, {}, undefined, tui, "/");
			card.updateResult(imageResult(png(32, 32, shade)));
			transcript.addChild(card);
		}
		for (let line = 0; line < 20; line++) transcript.addChild(new Text(`line-${line}.`, 0, 0));
		// A frame outside the main screen, as fullscreen paints it: only the tail is there yet.
		transcript.render(100);
		const render = vi.spyOn(transcript, "render");
		tui.addChild(transcript);
		try {
			tui.renderNow();
			expect(render.mock.results.at(-1)?.value.join("\n")).toContain("line-19.");
			await filled.promise;
			tui.renderNow();
			const text = render.mock.results.at(-1)?.value.join("\n");
			expect(text.match(/custom_tool/g)).toHaveLength(2);
			expect(text).toContain("line-0.");
			expect(text).toContain("line-19.");
		} finally {
			transcript.clear();
			tui.stop();
			vi.unstubAllEnvs();
		}
	});

	it("replaces same-length PNGs even when all five sampled regions match", () => {
		const make = (shade: number) => {
			const source = Buffer.from(png(32, 32, shade), "base64");
			const pad = (n: number) => pngChunk("tEXt", Buffer.from(`note\0${"a".repeat(n)}`));
			return Buffer.concat([
				source.subarray(0, 33),
				pad(400),
				source.subarray(33, -12),
				pad(3200),
				source.subarray(-12),
			]).toString("base64");
		};
		const first = make(10);
		const last = make(11);
		expect(first).not.toBe(last);
		expect(first.length).toBe(last.length);
		const images = new ToolExecutionImages(() => {});
		try {
			images.updateResult(imageResult(first));
			expect(transmittedPng(images.render(100))?.toString("base64")).toBe(first);
			images.updateResult(imageResult(last));
			expect(transmittedPng(images.render(100))?.toString("base64")).toBe(last);
		} finally {
			images.dispose();
		}
	});

	it("keep the preview of the image a result ends with when an earlier one is still being scaled", async () => {
		// Given: a partial result's screenshot is replaced by the final one before its preview is made
		const { images, changed } = watchedImages();
		const final = png(2000, 1000, 3);
		const ready = changed();
		images.updateResult(imageResult(png(2400, 1500, 1)));
		images.updateResult(imageResult(final));

		// When: the queue has made the one preview that is still wanted
		await ready;

		// Then
		expect(pixels(transmittedPng(images.render(100)))).toEqual({ width: 960, height: 480 });
		images.dispose();
	});

	const terminal = { columns: 100, rows: 30 } as ProcessTerminal;
	const kept = (card: ToolExecutionComponent) =>
		(card.presentationSnapshot.state.result?.content ?? []).map((part) =>
			part.type === "image" ? { type: part.type, data: part.data, mimeType: part.mimeType } : part,
		);

	it("leave the card's retained result without image data", () => {
		const card = new ToolExecutionComponent("custom_tool", "preview-card", {}, {}, undefined, new TUI(terminal), "/");
		const original = png(300, 200, 9);
		card.updateResult({
			...imageResult(original),
			content: [{ type: "text", text: "done" }, ...imageResult(original).content],
		});

		expect(kept(card)).toEqual([
			{ type: "text", text: "done" },
			{ type: "image", data: "", mimeType: "image/png" },
		]);
		expect(JSON.stringify(card.presentationSnapshot.state.result?.content)).toBe(JSON.stringify(kept(card)));
		expect(transmittedPng(card.render(100))?.toString("base64")).toBe(original);
		card.dispose();
	});

	it.each([
		["a tool without a renderer", undefined],
		["the built-in read tool", withBuiltInRenderers("read", undefined)],
	] as const)("are still named with their size where a terminal shows none: %s", (_name, definition) => {
		// Given: a terminal without images, and a card whose result keeps no image data
		setCapabilities({ images: null, trueColor: true, hyperlinks: true });
		const name = definition ? "read" : "custom_tool";
		const card = new ToolExecutionComponent(
			name,
			"text-card",
			{ path: "shot.png" },
			{},
			definition,
			new TUI(terminal),
			"/",
		);
		card.setExpanded(true);
		card.updateResult({
			content: [{ type: "text", text: "ok" }, ...imageResult(png(2000, 1468)).content],
			isError: false,
		});

		// When
		const text = card
			.render(100)
			.join("\n")
			.replace(/\x1b\[[0-9;]*m/g, "");

		// Then: the line a card has always shown for an image it cannot draw
		expect(kept(card).at(-1)).toEqual({ type: "image", data: "", mimeType: "image/png" });
		expect(text).toContain("[Image: [image/png] 2000x1468]");
		card.dispose();
	});

	it.each([
		["whole, as it always was", {}, (original: string) => original],
		["without data when it says it reads none", { renderResultWithoutImageData: true }, () => ""],
	] as const)("are handed to a tool's own result renderer %s", (_name, flag, expected) => {
		// Given: a tool that draws its own result
		const seen: string[] = [];
		const definition: ToolRenderers = {
			renderResult: (result) => {
				seen.push(...result.content.flatMap((part) => (part.type === "image" ? [part.data] : [])));
				return new Text("own", 0, 0);
			},
			...flag,
		};
		const card = new ToolExecutionComponent("shot_tool", "own-card", {}, {}, definition, new TUI(terminal), "/");
		const original = png(300, 200, 5);

		// When
		card.updateResult(imageResult(original));
		card.render(100);

		// Then
		expect(seen.at(-1)).toBe(expected(original));
		card.dispose();
	});

	it("take the rows the image takes as it came, whatever size its preview is rounded to", () => {
		// Given: sizes whose preview, rounded to whole pixels, would take one row more or less than the image itself
		const box = imagePreviewBox(60);
		const rows = (widthPx: number, heightPx: number) => imageRows({ widthPx, heightPx }, 100, { maxWidthCells: 60 });
		const sizes: [number, number][] = [];
		for (let width = 961; width < 2000 && sizes.length < 4; width += 13) {
			for (let height = 700; height < 2000 && sizes.length < 4; height += 7) {
				const preview = imagePreviewSize(width, height, box);
				if (rows(preview.width, preview.height) !== rows(width, height)) sizes.push([width, height]);
			}
		}
		expect(sizes).toHaveLength(4);

		for (const [width, height] of sizes) {
			// When: the card holds the rows for a picture of that size
			const { images } = watchedImages();
			images.updateResult(imageResult(png(width, height)));
			const held = images.render(100);
			images.dispose();

			// Then: a spacer and the rows of the image itself
			expect(held).toHaveLength(1 + rows(width, height));
		}
	});

	it("tell the screen the pixels of the preview it is sent, in the rows of the image as it came", async () => {
		// Given: a screenshot whose preview, rounded to whole pixels, would take another number of rows than it does
		const [width, height] = [1467, 2000];
		const { images, changed } = watchedImages();
		const ready = changed();
		images.updateResult(imageResult(png(width, height)));
		await ready;

		// When
		const lines = images.render(100);
		const sent = pixels(transmittedPng(lines));
		const metadata = getKittyImageMetadata(lines.find((line) => line.includes("\x1b_G")) ?? "");

		// Then: what the screen counts against a terminal's image memory, and cuts when it crops, is the preview
		expect(sent?.width).toBeLessThan(width);
		expect({ width: metadata?.widthPx, height: metadata?.heightPx }).toEqual(sent);
		expect(metadata?.rows).toBe(imageRows({ widthPx: width, heightPx: height }, 100, { maxWidthCells: 60 }));
		images.dispose();
	});

	it("hold the rows of a photo as it is shown when its EXIF orientation lays it on its side", async () => {
		// Given: a 160x120 JPEG whose orientation (6) says it is shown turned, as 120x160
		const photon = await loadPhoton();
		if (!photon) throw new Error("Photon is not available");
		const plain = Buffer.from(
			new photon.PhotonImage(new Uint8Array(160 * 120 * 4).fill(128), 160, 120).get_bytes_jpeg(80),
		);
		const exif = Buffer.concat([
			Buffer.from("Exif\0\0"),
			Buffer.from("49492a0008000000010012010300010000000600000000000000", "hex"),
		]);
		const app1 = Buffer.alloc(4);
		app1.writeUInt16BE(0xffe1, 0);
		app1.writeUInt16BE(exif.length + 2, 2);
		const photo = Buffer.concat([plain.subarray(0, 2), app1, exif, plain.subarray(2)]).toString("base64");
		const { images, changed } = watchedImages();
		const ready = changed();
		images.updateResult({ content: [{ type: "image", data: photo, mimeType: "image/jpeg" }], isError: false });

		// When: it renders before and after its upright preview is made
		const held = images.render(100);
		await ready;
		const shown = images.render(100);
		const metadata = getKittyImageMetadata(shown.find((line) => line.includes("\x1b_G")) ?? "");

		// Then: the rows held are those of the upright photo, and it is drawn in the upright box it has on main (45x30
		// cells; laid out for the header's 160x120 it would be 60x23)
		const upright = { widthPx: 120, heightPx: 160 };
		expect(pixels(transmittedPng(shown))).toEqual({ width: 120, height: 160 });
		expect(held).toHaveLength(1 + imageRows(upright, 100, { maxWidthCells: 60 }));
		expect(shown).toHaveLength(held.length);
		expect({ columns: metadata?.columns, rows: metadata?.rows }).toEqual({ columns: 45, rows: 30 });
		images.dispose();
	});

	it("uses at most four decoders and reuses a free decoder after an error", async () => {
		const release = Promise.withResolvers<void>();
		const firstBatch = Promise.withResolvers<void>();
		const busy = new Set<ImagePreviewRenderer>();
		let peak = 0;
		let failed = false;
		const render = vi.spyOn(ImagePreviewRenderer.prototype, "render").mockImplementation(async function (
			this: ImagePreviewRenderer,
		) {
			if (busy.has(this)) throw new Error("concurrent requests on the same decoder");
			busy.add(this);
			peak = Math.max(busy.size, peak);
			if (busy.size === 4) firstBatch.resolve();
			await release.promise;
			busy.delete(this);
			if (!failed) {
				failed = true;
				throw new RangeError("Out of memory");
			}
			return null;
		});
		const cards = Array.from({ length: 8 }, (_, index) => {
			const card = watchedImages();
			const settled = card.changed();
			// Neither PNG nor JPEG: `Bun.Image`, where it is there, would take those.
			const data = Buffer.from(`not a png, queued picture ${index}`).toString("base64");
			card.images.updateResult({ content: [{ type: "image", data, mimeType: "image/webp" }], isError: false });
			return { ...card, settled };
		});
		try {
			await firstBatch.promise;
			release.resolve();
			await Promise.all(cards.map((card) => card.settled));
			expect(peak).toBe(4);
			expect(render).toHaveBeenCalledTimes(8);
			expect(new Set(render.mock.contexts).size).toBe(4);
		} finally {
			release.resolve();
			for (const card of cards) card.images.dispose();
			render.mockRestore();
		}
	});

	it("go on with the pictures queued behind one that could not be handled", async () => {
		// Given: three pictures only the image worker can read, and a worker call that throws for the first one tried
		const preview = { png: Buffer.from(png(8, 8), "base64"), width: 8, height: 8 };
		const render = vi
			.spyOn(ImagePreviewRenderer.prototype, "render")
			.mockImplementationOnce(() => {
				throw new RangeError("Out of memory");
			})
			.mockResolvedValue(preview);
		const cards = [1, 2, 3].map((shade) => {
			const watched = watchedImages();
			const settled = watched.changed();
			const data = Buffer.from(`not a png, picture ${shade}`).toString("base64");
			watched.images.updateResult({ content: [{ type: "image", data, mimeType: "image/jpeg" }], isError: false });
			return { ...watched, settled };
		});

		// When: the queue has gone through them
		await Promise.all(cards.map((card) => card.settled));

		// Then: each was tried, and the two the worker could read are shown
		expect(render).toHaveBeenCalledTimes(3);
		expect(cards.filter((card) => transmittedPng(card.images.render(100)) !== undefined)).toHaveLength(2);
		for (const card of cards) card.images.dispose();
		render.mockRestore();
	});
});
