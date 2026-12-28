import { crc32, deflateSync } from "node:zlib";
import {
	boundedCacheTotals,
	imageRows,
	type ProcessTerminal,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	Text,
	TUI,
} from "@earendil-works/pi-tui";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { getKittyImageMetadata } from "../../../tui/src/terminal-image.ts";
import { parseSessionEntryBytes } from "../../src/core/session-line-payloads.ts";
import { withBuiltInRenderers } from "../../src/core/tools/renderers/index.ts";
import { imagePreviewBox } from "../../src/modes/interactive/components/image-preview-store.ts";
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

	describe("that stayed in the session file", () => {
		/** A PNG too large to be read with its entry: every pixel another shade, so it does not compress away. */
		const screenshot = (width: number, height: number): string => {
			const ihdr = Buffer.alloc(13);
			ihdr.writeUInt32BE(width, 0);
			ihdr.writeUInt32BE(height, 4);
			ihdr[8] = 8;
			const raw = Buffer.alloc((width + 1) * height);
			for (let index = 0; index < raw.length; index++)
				raw[index] = index % (width + 1) === 0 ? 0 : (index * 7919) % 251;
			return Buffer.concat([
				Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				pngChunk("IHDR", ihdr),
				pngChunk("IDAT", deflateSync(raw, { level: 0 })),
				pngChunk("IEND", Buffer.alloc(0)),
			]).toString("base64");
		};
		const original = screenshot(1200, 900);
		const whole = { content: [{ type: "image" as const, data: original, mimeType: "image/png" }], isError: false };
		/** The result as a read that leaves images in the file gives it. */
		const withoutItsImage = () => {
			const line = Buffer.from(JSON.stringify({ type: "message", id: "1", parentId: null, message: whole }));
			const entry = parseSessionEntryBytes(line, { withoutImages: true }) as unknown as { message: typeof whole };
			return entry.message;
		};
		const rows = () => imageRows({ widthPx: 1200, heightPx: 900 }, 100, { maxWidthCells: 60 });
		const imageLines = (card: ToolExecutionComponent) => {
			const lines = card.render(100);
			return {
				labelled: lines.filter((line) => line.includes("[Image Loading...]")).length,
				sent: transmittedPng(lines) !== undefined,
				count: lines.length,
			};
		};
		const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
		/** A screen that is asked to render and paints nothing: these cards are rendered by hand. */
		const quietScreen = (): TUI => {
			const ui = new TUI(terminal);
			vi.spyOn(ui, "requestRender").mockImplementation(() => {});
			return ui;
		};
		const card = () => new ToolExecutionComponent("custom_tool", "lazy-card", {}, {}, undefined, quietScreen(), "/");

		it("hold their rows without being read, and are read when the card comes near the viewport", async () => {
			// Given: a card built from a result read without its image
			const lazy = card();
			const load = vi.fn(async () => whole);
			const result = withoutItsImage();
			expect(result.content[0]?.data).toBe("");
			lazy.updateResult(result, false, load);

			// When: it is rendered, as the transcript renders every card once to measure it
			const measured = imageLines(lazy);

			// Then: the rows of the image are held under the label, and nothing was read for it
			expect(measured.labelled).toBe(1);
			expect(measured.sent).toBe(false);
			expect(load).not.toHaveBeenCalled();

			// When: the card comes near the viewport, and its image has been read and scaled
			lazy.nearViewport();
			lazy.nearViewport();
			await vi.waitFor(() => expect(imageLines(lazy).sent).toBe(true), { timeout: 3000, interval: 10 });

			// Then: read once, shown in the rows that were held
			expect(load).toHaveBeenCalledTimes(1);
			expect(imageLines(lazy)).toEqual({ labelled: 0, sent: true, count: measured.count });
			expect(measured.count).toBeGreaterThan(rows());
			lazy.dispose();
		});

		it.each([
			["is gone from the session", async () => undefined],
			["cannot be read", async () => Promise.reject(new Error("unreadable"))],
		] as const)("show the text that stands for an image when the entry %s", async (_name, load) => {
			// Given
			const lazy = card();
			lazy.updateResult(withoutItsImage(), false, load);

			// When
			lazy.nearViewport();
			await settled();
			await settled();
			const text = lazy
				.render(100)
				.join("\n")
				.replace(/\x1b\[[0-9;]*m/g, "");

			// Then
			expect(text).toContain("[image: image/png]");
			expect(text).not.toContain("[Image Loading...]");
			expect(transmittedPng(lazy.render(100))).toBeUndefined();
			lazy.dispose();
		});

		it("keep a result that arrived while they were being read", async () => {
			// Given: a read that ends after the card was given another result
			const lazy = card();
			let finish: (result: typeof whole) => void = () => {};
			const load = () =>
				new Promise<typeof whole>((resolve) => {
					finish = resolve;
				});
			lazy.updateResult(withoutItsImage(), false, load);
			lazy.nearViewport();
			const newer = png(300, 200, 4);
			lazy.updateResult(imageResult(newer));

			// When
			finish(whole);
			await settled();

			// Then
			expect(transmittedPng(lazy.render(100))?.toString("base64")).toBe(newer);
			lazy.dispose();
		});

		it("are not read where a terminal shows no images, and are still named with their size", () => {
			// Given
			setCapabilities({ images: null, trueColor: true, hyperlinks: true });
			const lazy = card();
			const load = vi.fn(async () => whole);
			lazy.setExpanded(true);
			lazy.updateResult(withoutItsImage(), false, load);

			// When
			lazy.nearViewport();
			const text = lazy
				.render(100)
				.join("\n")
				.replace(/\x1b\[[0-9;]*m/g, "");

			// Then
			expect(load).not.toHaveBeenCalled();
			expect(text).toContain("[Image: [image/png] 1200x900]");
			lazy.dispose();
		});

		it("hold the rows of a photo on its side from its head, and show it in them", async () => {
			// Given: a 640x480 JPEG that its orientation (6) shows as 480x640, too large to be read with its entry
			const photon = await loadPhoton();
			if (!photon) throw new Error("Photon is not available");
			const noise = Uint8Array.from(
				{ length: 640 * 480 * 4 },
				(_, index) => (index * 7919 + (index >> 3) * 31) % 256,
			);
			const plain = Buffer.from(new photon.PhotonImage(noise, 640, 480).get_bytes_jpeg(95));
			const exif = Buffer.concat([
				Buffer.from("Exif\0\0"),
				Buffer.from("49492a0008000000010012010300010000000600000000000000", "hex"),
			]);
			const app1 = Buffer.alloc(4);
			app1.writeUInt16BE(0xffe1, 0);
			app1.writeUInt16BE(exif.length + 2, 2);
			const data = Buffer.concat([plain.subarray(0, 2), app1, exif, plain.subarray(2)]).toString("base64");
			const photo = { content: [{ type: "image" as const, data, mimeType: "image/jpeg" }], isError: false };
			const line = Buffer.from(JSON.stringify({ type: "message", id: "1", parentId: null, message: photo }));
			const left = (parseSessionEntryBytes(line, { withoutImages: true }) as unknown as { message: typeof photo })
				.message;
			expect(left.content[0]?.data).toBe("");
			const whole = card();
			whole.updateResult(photo);
			const lazy = card();
			const load = vi.fn(async () => photo);

			// When: the card is rendered without the photo, then comes near the viewport
			lazy.updateResult(left, false, load);
			const held = imageLines(lazy);
			const unread = load.mock.calls.length;
			lazy.nearViewport();
			await vi.waitFor(() => expect(imageLines(lazy).sent).toBe(true), { timeout: 3000, interval: 10 });

			// Then: the rows held without reading it are those of the photo shown upright, as a card given it whole holds
			expect({ unread, labelled: held.labelled }).toEqual({ unread: 0, labelled: 1 });
			expect(held.count).toBe(imageLines(whole).count);
			expect(imageLines(lazy).count).toBe(held.count);
			lazy.dispose();
			whole.dispose();
		});

		it("are read at once when their head does not tell the size they are shown with", async () => {
			// Given: a JPEG left in the file. An orientation that lays it on its side may be anywhere in it.
			const jpeg = {
				content: [{ type: "image" as const, data: "/9j/".padEnd(48_000, "A"), mimeType: "image/jpeg" }],
				isError: false,
			};
			const line = Buffer.from(JSON.stringify({ type: "message", id: "1", parentId: null, message: jpeg }));
			const left = (parseSessionEntryBytes(line, { withoutImages: true }) as unknown as { message: typeof jpeg })
				.message;
			const lazy = card();
			const load = vi.fn(async () => jpeg);

			// When: no viewport has been reported
			lazy.updateResult(left, false, load);
			await settled();

			// Then
			expect(left.content[0]?.data).toBe("");
			expect(load).toHaveBeenCalledTimes(1);
			lazy.dispose();
		});

		it("are read at once for a tool whose own renderer reads them", async () => {
			// Given
			const seen: string[] = [];
			const definition: ToolRenderers = {
				renderResult: (result) => {
					seen.push(...result.content.flatMap((part) => (part.type === "image" ? [part.data] : [])));
					return new Text("own", 0, 0);
				},
			};
			const own = new ToolExecutionComponent("shot_tool", "own-lazy", {}, {}, definition, quietScreen(), "/");
			const load = vi.fn(async () => whole);

			// When: no viewport has been reported
			own.updateResult(withoutItsImage(), false, load);
			await settled();
			own.render(100);

			// Then
			expect(load).toHaveBeenCalledTimes(1);
			expect(seen.at(-1)).toBe(original);
			own.dispose();
		});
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
