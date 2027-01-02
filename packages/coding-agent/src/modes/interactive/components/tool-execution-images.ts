import { createHash } from "node:crypto";
import {
	allocateImageId,
	type Component,
	Container,
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	IMAGE_LOADING_LABEL,
	Image,
	type ImageDimensions,
	imageFallback,
	imagePlaceholderRows,
	imageRows,
	imagesStayOff,
	Spacer,
	sanitizeTerminalLabel,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { withoutImageDataKeepingSize } from "../../../core/tools/render-utils.ts";
import { getExifOrientation } from "../../../utils/exif-orientation.ts";
import { type ImagePreviewBox, imagePreviewSize } from "../../../utils/image-resize.ts";
import { theme } from "../theme/theme.ts";
import { HeldRows } from "./held-rows.ts";
import {
	imagePreviewBox,
	keepImageAsPreview,
	requestImagePreview,
	type StoredImagePreview,
} from "./image-preview-store.ts";
import type { ToolExecutionResult } from "./tool-execution-types.ts";

export type ToolExecutionImageOptions = {
	readonly showImages: boolean;
	readonly maxWidthCells: number;
	readonly showRendererFallback: boolean;
};

/** One image of the result, on its way from what the tool returned to the preview the card shows. */
type ImageSlot = {
	readonly fingerprint: string;
	readonly mimeType: string;
	/** What the tool returned, held until the preview is stored; held for good when no preview can be made. */
	source: string | undefined;
	/**
	 * The pixels the image's rows are laid out for: its own as it is shown (`shownSize`), read from its header, so the
	 * rows are those of the image as the tool returned it and are known before a preview exists. A preview's, when the
	 * header could not be read.
	 */
	size: ImageDimensions | undefined;
	preview: StoredImagePreview | undefined;
	failed: boolean;
	/** One Kitty id for every time the image is built again, so a terminal replaces it instead of collecting copies. */
	imageId: number | undefined;
	/** Its rows were painted as placeholder cells: they stay so until its data is there. */
	cells?: boolean;
	cancel: (() => void) | undefined;
	/**
	 * What names the image, for one that arrived on a terminal whose images stay off (`imagesStayOff`): no preview is
	 * made of it and nothing of it is kept. Should the user turn images on later, this stands where its picture would.
	 */
	readonly name?: string;
};

/**
 * The pixels an image is shown with: its header's, with the sides swapped when an EXIF orientation lays it on its
 * side. The preview of such a photo is made upright, and the card holds the rows of that.
 */
function shownSize(data: string, mimeType: string): ImageDimensions | undefined {
	const size = getImageDimensions(data, mimeType) ?? undefined;
	// PNG and GIF carry no orientation the preview follows.
	if (!size || mimeType === "image/png" || mimeType === "image/gif") return size;
	const onItsSide = getExifOrientation(Buffer.from(data, "base64")) >= 5;
	return onItsSide ? { widthPx: size.heightPx, heightPx: size.widthPx } : size;
}

/**
 * The result without its images' data: the card's image rows own the pictures, so the card does not keep them twice.
 * Each image part keeps its size, which is all the text of a card says about an image.
 */
export function withoutImageData(result: ToolExecutionResult): ToolExecutionResult {
	if (!result.content.some((part) => part.type === "image" && part.data)) return result;
	return {
		...result,
		content: result.content.map((part) => (part.type === "image" ? withoutImageDataKeepingSize(part) : part)),
	};
}

/**
 * The images of a tool result. Each is kept as a preview no larger than the cells it is drawn in
 * (`image-preview-store.ts`), and the components that hold its data exist only while `render` runs: what stays in
 * memory is the lines the card and the transcript cache, which are bounded and released, and never a copy per card.
 * While the card's spinner runs, the card is drawn again for every step and the rows of its pictures are held.
 * A card that is not painted (released by the transcript, or folded into an exploration group) keeps no picture.
 */
export class ToolExecutionImages extends Container {
	private readonly onAsyncChange: () => void;
	private readonly holdFrames: () => () => void;
	private slots: ImageSlot[] = [];
	private options: ToolExecutionImageOptions = {
		showImages: true,
		maxWidthCells: 60,
		showRendererFallback: false,
	};
	private readonly held = new HeldRows();
	private holding = false;
	private picturesHeld = false;

	/** `holdFrames` keeps the screen from painting the card until a preview is there (`TUI.holdFrames`). */
	constructor(onAsyncChange: () => void, holdFrames: () => () => void = () => () => {}) {
		super();
		this.onAsyncChange = onAsyncChange;
		this.holdFrames = holdFrames;
	}

	/** Names the pictures this card draws, or undefined when it draws none. */
	pictureKey(): string | undefined {
		if (this.slots.length === 0 || !this.options.showImages || !getCapabilities().images) return undefined;
		return this.slots.map((slot) => slot.fingerprint).join();
	}

	/**
	 * While on, a terminal with Kitty placeholder cells gets the cells of the pictures without their data. True when this
	 * changed what the card renders.
	 */
	holdPictures(on: boolean): boolean {
		if (this.picturesHeld === on) return false;
		this.picturesHeld = on;
		this.held.release();
		return true;
	}

	updateOptions(options: ToolExecutionImageOptions): void {
		const normalizedOptions = {
			...options,
			maxWidthCells: Math.max(1, Math.floor(options.maxWidthCells)),
		};
		if (
			this.options.showImages === normalizedOptions.showImages &&
			this.options.maxWidthCells === normalizedOptions.maxWidthCells &&
			this.options.showRendererFallback === normalizedOptions.showRendererFallback
		) {
			return;
		}
		this.options = normalizedOptions;
		this.held.release();
	}

	updateResult(result: ToolExecutionResult): void {
		const images = result.content.filter((part) => part.type === "image" && part.data && part.mimeType);
		const slots = images.flatMap((image, index) => {
			if (image.type !== "image") return [];
			// The whole payload: a sampled one can miss an edit between its samples.
			const fingerprint = `${image.mimeType}:${createHash("sha256").update(image.data, "latin1").digest("hex")}`;
			const current = this.slots[index];
			// A slot that only names its image is not kept once images are on: the image has arrived again, with its data.
			if (current?.fingerprint === fingerprint && (current.name === undefined || imagesStayOff())) return [current];
			current?.cancel?.();
			return [this.slotFor(image.data, image.mimeType, fingerprint)];
		});
		for (const dropped of this.slots.slice(slots.length)) dropped.cancel?.();
		this.slots = slots;
		this.held.release();
	}

	/** While on, the pictures' rows are drawn once and reused until a picture, the options or the terminal change. */
	holdRows(on: boolean): void {
		this.holding = on;
		if (!on) this.held.release();
	}

	override invalidate(): void {
		this.held.release();
		super.invalidate();
	}

	override render(width: number): string[] {
		if (this.slots.length === 0) return [];
		const cell = getCellDimensions();
		const key = `${JSON.stringify(getCapabilities())}:${cell.widthPx}x${cell.heightPx}`;
		const held = this.held.read(width, key);
		if (held) return [...held];
		this.build();
		try {
			const lines = super.render(width);
			if (this.holding) this.held.hold(width, key, lines);
			return lines;
		} finally {
			this.release();
		}
	}

	override dispose(): void {
		this.holdRows(false);
		for (const slot of this.slots) slot.cancel?.();
		this.slots = [];
		super.dispose();
	}

	private slotFor(data: string, mimeType: string, fingerprint: string): ImageSlot {
		// A terminal whose images stay off shows none of this: scaling each picture for it is work nobody sees. One whose
		// images are off only for now (fullscreen in iTerm2, a tmux pane out of sight) draws the picture later.
		if (imagesStayOff()) {
			return {
				fingerprint,
				mimeType,
				source: undefined,
				size: undefined,
				preview: undefined,
				failed: false,
				imageId: undefined,
				cancel: undefined,
				name: imageFallback(mimeType, getImageDimensions(data, mimeType) ?? undefined),
			};
		}
		const slot: ImageSlot = {
			fingerprint,
			mimeType,
			source: data,
			size: shownSize(data, mimeType),
			preview: undefined,
			failed: false,
			imageId: undefined,
			cancel: undefined,
		};
		if (mimeType === "image/png") {
			this.preview(slot, data);
			return slot;
		}
		// Any other format becomes a PNG in the image worker: Kitty shows only PNGs, and decoding here would grow this
		// thread's Photon memory, which never shrinks, by the size of the largest image.
		this.request(slot, data, imagePreviewBox(this.options.maxWidthCells));
		return slot;
	}

	private request(slot: ImageSlot, data: string, box: ImagePreviewBox): void {
		const release = this.options.showImages && getCapabilities().images ? this.holdFrames() : () => {};
		const cancel = requestImagePreview(data, box, (preview) => {
			slot.cancel = undefined;
			if (preview) {
				slot.preview = preview;
				slot.size ??= { widthPx: preview.widthPx, heightPx: preview.heightPx };
				slot.source = undefined;
			} else slot.failed = true;
			this.held.release();
			this.onAsyncChange();
			release();
		});
		slot.cancel = () => {
			cancel();
			release();
		};
	}

	/** Stores `png` as the slot's preview: at once when it already fits the cells, else when the queue has scaled it. */
	private preview(slot: ImageSlot, png: string): void {
		const dimensions = slot.size;
		// A PNG without a readable header cannot be decoded either: it is shown as it came.
		if (!dimensions) {
			slot.failed = true;
			return;
		}
		const box = imagePreviewBox(this.options.maxWidthCells);
		const size = imagePreviewSize(dimensions.widthPx, dimensions.heightPx, box);
		if (size.width === dimensions.widthPx && size.height === dimensions.heightPx) {
			slot.preview = keepImageAsPreview(png, dimensions);
			slot.source = undefined;
			return;
		}
		this.request(slot, png, box);
	}

	private release(): void {
		for (const child of this.children) child.dispose?.();
		this.clear();
	}

	private build(): void {
		const images = getCapabilities().images;
		if (!this.options.showImages || !images) return;
		for (const slot of this.slots) {
			if (images === "kitty") slot.imageId ??= allocateImageId();
			const component = this.componentFor(slot, images);
			if (!component) continue;
			this.addChild(new Spacer(1));
			this.addChild(component);
		}
	}

	private componentFor(slot: ImageSlot, images: "kitty" | "iterm2"): Component | undefined {
		const imageOptions = { maxWidthCells: this.options.maxWidthCells, imageId: slot.imageId };
		const imageTheme = { fallbackColor: (text: string) => theme.fg("toolOutput", text) };
		if (slot.name !== undefined) return new Text(theme.fg("toolOutput", slot.name), 0, 0);
		const data = slot.preview?.base64();
		const { size, imageId } = slot;
		const waiting = this.picturesHeld || (slot.cells && data === undefined);
		if (waiting && size && !slot.failed && imageId !== undefined && getCapabilities().kittyUnicodePlaceholders) {
			slot.cells = true;
			return {
				render: (width) => imagePlaceholderRows(size, width, imageId, imageOptions),
				invalidate: () => {},
			};
		}
		if (slot.preview && data !== undefined) {
			// Laid out for the image's own size, not the preview's rounded one: the rows a card takes do not depend on
			// how its picture was scaled. The pixels are the preview's: they are what a terminal decodes.
			return new Image(
				data,
				"image/png",
				imageTheme,
				{ ...imageOptions, layoutDimensions: slot.size },
				{ widthPx: slot.preview.widthPx, heightPx: slot.preview.heightPx },
			);
		}
		// The rows the image will take, under a label, so the card does not change its height when the preview arrives.
		if (size && !slot.failed) {
			return {
				render: (width) => {
					const label = truncateToWidth(theme.fg("toolOutput", IMAGE_LOADING_LABEL), width);
					return Array.from({ length: imageRows(size, width, imageOptions) }, (_, row) =>
						row === 0 ? label : "",
					);
				},
				invalidate: () => {},
			};
		}
		// Not a PNG yet, or never one: Kitty shows only PNGs, other protocols take the image as the tool returned it.
		if (slot.source === undefined) return undefined;
		if (images === "kitty" && slot.mimeType !== "image/png") {
			return this.options.showRendererFallback
				? new Text(theme.fg("toolOutput", `[image: ${sanitizeTerminalLabel(slot.mimeType)}]`), 0, 0)
				: undefined;
		}
		return new Image(slot.source, slot.mimeType, imageTheme, imageOptions);
	}
}
