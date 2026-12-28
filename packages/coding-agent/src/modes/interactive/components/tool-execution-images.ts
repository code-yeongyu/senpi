import {
	allocateImageId,
	type Component,
	Container,
	getCapabilities,
	getImageDimensions,
	Image,
	type ImageDimensions,
	imageRows,
	Spacer,
	sanitizeTerminalLabel,
	Text,
} from "@earendil-works/pi-tui";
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
	/** The preview's pixels, known from the image's header before the preview exists. */
	size: ImageDimensions | undefined;
	preview: StoredImagePreview | undefined;
	failed: boolean;
	/** One Kitty id for every time the image is built again, so a terminal replaces it instead of collecting copies. */
	imageId: number | undefined;
	cancel: (() => void) | undefined;
};

const FINGERPRINT_SAMPLE = 64;

/**
 * Tells one image of a result from another without reading all of it. A hash of five samples, not the samples: a slice
 * of a string keeps the whole string in memory, and the fingerprint outlives the image.
 */
function fingerprintOf(data: string, mimeType: string): string {
	let hash = 0x811c9dc5;
	for (const at of [0, 0.25, 0.5, 0.75, 1]) {
		const start = Math.floor(Math.max(0, data.length - FINGERPRINT_SAMPLE) * at);
		const end = Math.min(data.length, start + FINGERPRINT_SAMPLE);
		for (let index = start; index < end; index++) hash = Math.imul(hash ^ data.charCodeAt(index), 0x01000193);
	}
	return `${mimeType}:${data.length}:${(hash >>> 0).toString(36)}`;
}

/** The result without its images' data: the card's image rows own the pictures, so the card does not keep them twice. */
export function withoutImageData(result: ToolExecutionResult): ToolExecutionResult {
	if (!result.content.some((part) => part.type === "image" && part.data)) return result;
	return { ...result, content: result.content.map((part) => (part.type === "image" ? { ...part, data: "" } : part)) };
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

	updateResult(result: ToolExecutionResult): void {
		const images = result.content.filter((part) => part.type === "image" && part.data && part.mimeType);
		const slots = images.flatMap((image, index) => {
			if (image.type !== "image") return [];
			const fingerprint = fingerprintOf(image.data, image.mimeType);
			const current = this.slots[index];
			if (current?.fingerprint === fingerprint) return [current];
			current?.cancel?.();
			return [this.slotFor(image.data, image.mimeType, fingerprint)];
		});
		for (const dropped of this.slots.slice(slots.length)) dropped.cancel?.();
		this.slots = slots;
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

	private slotFor(data: string, mimeType: string, fingerprint: string): ImageSlot {
		const slot: ImageSlot = {
			fingerprint,
			mimeType,
			source: data,
			size: undefined,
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
		slot.cancel = requestImagePreview(data, box, (preview) => {
			slot.cancel = undefined;
			if (preview) {
				slot.preview = preview;
				slot.size = { widthPx: preview.widthPx, heightPx: preview.heightPx };
				slot.source = undefined;
			} else slot.failed = true;
			this.onAsyncChange();
		});
	}

	/** Stores `png` as the slot's preview: at once when it already fits the cells, else when the queue has scaled it. */
	private preview(slot: ImageSlot, png: string): void {
		const dimensions = getImageDimensions(png, "image/png");
		// A PNG without a readable header cannot be decoded either: it is shown as it came.
		if (!dimensions) {
			slot.failed = true;
			return;
		}
		const box = imagePreviewBox(this.options.maxWidthCells);
		const size = imagePreviewSize(dimensions.widthPx, dimensions.heightPx, box);
		slot.size = { widthPx: size.width, heightPx: size.height };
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
			return new Image(data, "image/png", imageTheme, imageOptions, {
				widthPx: slot.preview.widthPx,
				heightPx: slot.preview.heightPx,
			});
		}
		// The rows the picture will take, so the card does not change its height when the preview arrives.
		const size = slot.size;
		if (size && !slot.failed) {
			return {
				render: (width) => Array.from({ length: imageRows(size, width, imageOptions) }, () => ""),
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
