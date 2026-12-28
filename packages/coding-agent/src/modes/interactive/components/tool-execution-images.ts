import {
	allocateImageId,
	type Component,
	Container,
	getCapabilities,
	getImageDimensions,
	IMAGE_LOADING_LABEL,
	Image,
	type ImageDimensions,
	imageRows,
	payloadFingerprint,
	Spacer,
	sanitizeTerminalLabel,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { omittedImageHead } from "../../../core/session-line-payloads.ts";
import { withoutImageDataKeepingSize } from "../../../core/tools/render-utils.ts";
import { getExifOrientation } from "../../../utils/exif-orientation.ts";
import { type ImagePreviewBox, imagePreviewSize } from "../../../utils/image-resize.ts";
import { theme } from "../theme/theme.ts";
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
	/** The image's data is still in the session file: the card reads it when it comes near the viewport. */
	deferred: boolean;
	/** One Kitty id for every time the image is built again, so a terminal replaces it instead of collecting copies. */
	imageId: number | undefined;
	cancel: (() => void) | undefined;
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
 * Whether the head of an image holds everything that says how it is shown, so that `shownSize` of the head is that
 * of the image. A PNG or a GIF: always. A JPEG: when the head reaches its scan, since the segments before the scan are
 * all that can hold an orientation. A WebP: when it says that it carries no EXIF data, which would follow the picture.
 */
function headTellsShownSize(head: string, mimeType: string): boolean {
	if (mimeType === "image/png" || mimeType === "image/gif") return true;
	const bytes = Buffer.from(head, "base64");
	if (mimeType === "image/jpeg") {
		for (let at = 2; at + 4 <= bytes.length && bytes[at] === 0xff;) {
			const marker = bytes[at + 1];
			if (marker === 0xda) return true;
			at += marker === 0xff ? 1 : 2 + (((bytes[at + 2] ?? 0) << 8) | (bytes[at + 3] ?? 0));
		}
		return false;
	}
	if (mimeType === "image/webp") {
		const extended = bytes.toString("latin1", 12, 16) === "VP8X";
		return bytes.length >= 21 && (!extended || ((bytes[20] ?? 0) & 0x08) === 0);
	}
	return false;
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
 * A card that is not painted (released by the transcript, or folded into an exploration group) keeps no picture.
 */
export class ToolExecutionImages extends Container {
	private readonly onAsyncChange: () => void;
	private slots: ImageSlot[] = [];
	private options: ToolExecutionImageOptions = {
		showImages: true,
		maxWidthCells: 60,
		showRendererFallback: false,
	};

	constructor(onAsyncChange: () => void) {
		super();
		this.onAsyncChange = onAsyncChange;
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
	}

	/**
	 * `deferred`: the result was read without its images' data, which the card reads later. Such an image holds its
	 * rows, known from the head of its data, until then.
	 */
	updateResult(result: ToolExecutionResult, deferred = false): void {
		const images = result.content.filter((part) => part.type === "image" && part.mimeType && (part.data || deferred));
		const slots = images.flatMap((image, index) => {
			if (image.type !== "image") return [];
			const fingerprint = image.data
				? `${image.mimeType}:${payloadFingerprint(image.data)}`
				: `deferred:${image.mimeType}:${index}`;
			const current = this.slots[index];
			if (current?.fingerprint === fingerprint) return [current];
			current?.cancel?.();
			if (image.data) return [this.slotFor(image.data, image.mimeType, fingerprint)];
			// Without a size the card cannot hold the image's rows, and reads it at once.
			const head = omittedImageHead(image);
			const size =
				head !== undefined && headTellsShownSize(head, image.mimeType)
					? shownSize(head, image.mimeType)
					: undefined;
			return [this.deferredSlot(image.mimeType, fingerprint, size)];
		});
		for (const dropped of this.slots.slice(slots.length)) dropped.cancel?.();
		this.slots = slots;
	}

	/** Whether an image of the result is still to be read. */
	get hasDeferred(): boolean {
		return this.slots.some((slot) => slot.deferred && !slot.failed);
	}

	/** Whether an image that is still to be read has no known size, so its rows cannot be held. */
	get hasUnsizedDeferred(): boolean {
		return this.slots.some((slot) => slot.deferred && !slot.failed && slot.size === undefined);
	}

	/** The images that were to be read could not be: each is shown as the text that stands for it. */
	failDeferred(): void {
		for (const slot of this.slots) if (slot.deferred) slot.failed = true;
	}

	override render(width: number): string[] {
		this.build();
		try {
			return super.render(width);
		} finally {
			this.release();
		}
	}

	override dispose(): void {
		for (const slot of this.slots) slot.cancel?.();
		this.slots = [];
		super.dispose();
	}

	private deferredSlot(mimeType: string, fingerprint: string, size: ImageDimensions | undefined): ImageSlot {
		return {
			fingerprint,
			mimeType,
			source: undefined,
			size,
			preview: undefined,
			failed: false,
			deferred: true,
			imageId: undefined,
			cancel: undefined,
		};
	}

	private slotFor(data: string, mimeType: string, fingerprint: string): ImageSlot {
		const slot: ImageSlot = {
			fingerprint,
			mimeType,
			source: data,
			size: shownSize(data, mimeType),
			preview: undefined,
			failed: false,
			deferred: false,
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
		slot.cancel = requestImagePreview(data, box, (preview) => {
			slot.cancel = undefined;
			if (preview) {
				slot.preview = preview;
				slot.size ??= { widthPx: preview.widthPx, heightPx: preview.heightPx };
				slot.source = undefined;
			} else slot.failed = true;
			this.onAsyncChange();
		});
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
		const data = slot.preview?.base64();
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
		const size = slot.size;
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
		// An image that is still to be read and whose size its head did not tell holds one row until it is.
		if (slot.deferred && !slot.failed) {
			return new Text(truncateToWidth(theme.fg("toolOutput", IMAGE_LOADING_LABEL), 200), 0, 0);
		}
		// An image that could not be read from the session: the text that stands for one.
		if (slot.deferred) {
			return new Text(theme.fg("toolOutput", `[image: ${sanitizeTerminalLabel(slot.mimeType)}]`), 0, 0);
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
