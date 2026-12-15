import {
	BoundedCache,
	type Component,
	Container,
	getCapabilities,
	Image,
	Spacer,
	sanitizeTerminalLabel,
	Text,
} from "@earendil-works/pi-tui";
import { convertToPng } from "../../../utils/image-convert.ts";
import { theme } from "../theme/theme.ts";
import type { ToolExecutionResult } from "./tool-execution-types.ts";

type ConvertedImage = NonNullable<Awaited<ReturnType<typeof convertToPng>>>;

type ConvertedImageEntry = {
	readonly sourceData: string;
	readonly sourceMimeType: string;
	readonly converted: ConvertedImage;
};

// Converted PNGs of every card share one cache charged to the TUI's process budget, keyed by card and image
// index. A conversion the cache evicted or refused is converted again when the card next needs it.
const convertedImages = new BoundedCache<string, ConvertedImageEntry>({
	name: "tool-execution.converted-images",
	maxEntries: 64,
	maxBytes: 8 * 1024 * 1024, // UTF-16 bytes: 2 per code unit of the key, both base64 payloads and both MIME types
	maxEntryBytes: 8 * 1024 * 1024,
	sizeOf: (key, entry) =>
		(key.length +
			entry.sourceData.length +
			entry.sourceMimeType.length +
			entry.converted.data.length +
			entry.converted.mimeType.length) *
		2,
});
let nextImagesKey = 0;

export type ToolExecutionImageOptions = {
	readonly showImages: boolean;
	readonly maxWidthCells: number;
	readonly showRendererFallback: boolean;
};

export class ToolExecutionImages extends Container {
	private readonly onAsyncChange: () => void;
	private readonly imagesKey = nextImagesKey++;
	private result?: ToolExecutionResult;
	private resultGeneration = 0;
	// Conversions the image children show, by index: the children hold the same data, so keeping them here
	// costs nothing and a shown image survives its eviction from the shared cache.
	private shownConversions = new Map<number, ConvertedImageEntry>();
	private readonly cachedIndexes = new Set<number>();
	// Converting, or failed, for the current result: neither starts another conversion.
	private readonly requestedConversions = new Set<number>();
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
		this.rebuild();
		// Shows images again after the shared cache evicted a conversion while they were hidden.
		this.maybeConvertImagesForKitty();
	}

	updateResult(result: ToolExecutionResult): void {
		this.resultGeneration += 1;
		this.result = result;
		this.requestedConversions.clear();
		this.pruneConvertedImages();
		this.rebuild();
		this.maybeConvertImagesForKitty();
	}

	override dispose(): void {
		for (const index of this.cachedIndexes) convertedImages.delete(this.conversionKey(index));
		this.cachedIndexes.clear();
		super.dispose();
	}

	private imageBlocks() {
		return this.result?.content.filter((part) => part.type === "image") ?? [];
	}

	private conversionKey(index: number): string {
		return `${this.imagesKey}:${index}`;
	}

	private conversionFor(index: number, data: string, mimeType: string): ConvertedImageEntry | undefined {
		const shown = this.shownConversions.get(index);
		if (shown?.sourceData === data && shown.sourceMimeType === mimeType) return shown;
		const cached = convertedImages.get(this.conversionKey(index));
		return cached?.sourceData === data && cached.sourceMimeType === mimeType ? cached : undefined;
	}

	private pruneConvertedImages(): void {
		const imageBlocks = this.imageBlocks();
		for (const index of this.cachedIndexes) {
			const key = this.conversionKey(index);
			const cached = convertedImages.get(key);
			const image = imageBlocks[index];
			if (cached && image?.data === cached.sourceData && image.mimeType === cached.sourceMimeType) continue;
			convertedImages.delete(key);
			this.cachedIndexes.delete(index);
		}
	}

	private maybeConvertImagesForKitty(): void {
		if (getCapabilities().images !== "kitty" || !this.result) return;

		const generation = this.resultGeneration;
		const imageBlocks = this.imageBlocks();
		for (let index = 0; index < imageBlocks.length; index += 1) {
			const image = imageBlocks[index];
			if (!image?.data || !image.mimeType || image.mimeType === "image/png") continue;
			const sourceData = image.data;
			const sourceMimeType = image.mimeType;
			if (this.requestedConversions.has(index) || this.conversionFor(index, sourceData, sourceMimeType)) continue;
			this.requestedConversions.add(index);

			convertToPng(sourceData, sourceMimeType).then((converted) => {
				if (!converted || this.resultGeneration !== generation) return;
				const currentImage = this.imageBlocks()[index];
				if (!currentImage || currentImage.data !== sourceData || currentImage.mimeType !== sourceMimeType) return;

				// Requested again if the shared cache later evicts it.
				this.requestedConversions.delete(index);
				const entry = { sourceData, sourceMimeType, converted };
				if (convertedImages.set(this.conversionKey(index), entry)) this.cachedIndexes.add(index);
				// Shown even when the cache refused it.
				this.shownConversions.set(index, entry);
				this.rebuild();
				this.onAsyncChange();
			});
		}
	}

	private rebuild(): void {
		this.clear();
		const capabilities = getCapabilities();
		if (!this.options.showImages || !capabilities.images) {
			this.shownConversions.clear();
			return;
		}

		const shown = new Map<number, ConvertedImageEntry>();
		const imageBlocks = this.imageBlocks();
		for (let index = 0; index < imageBlocks.length; index += 1) {
			const image = imageBlocks[index];
			if (!image?.data || !image.mimeType) continue;
			const conversion = this.conversionFor(index, image.data, image.mimeType);
			if (conversion) shown.set(index, conversion);
			const imageData = conversion?.converted.data ?? image.data;
			const imageMimeType = conversion?.converted.mimeType ?? image.mimeType;
			if (capabilities.images === "kitty" && imageMimeType !== "image/png") {
				if (this.options.showRendererFallback) {
					this.addImageComponent(
						new Text(theme.fg("toolOutput", `[image: ${sanitizeTerminalLabel(imageMimeType)}]`), 0, 0),
					);
				}
				continue;
			}

			this.addImageComponent(
				new Image(
					imageData,
					imageMimeType,
					{ fallbackColor: (text: string) => theme.fg("toolOutput", text) },
					{ maxWidthCells: this.options.maxWidthCells },
				),
			);
		}
		this.shownConversions = shown;
	}

	private addImageComponent(component: Component): void {
		this.addChild(new Spacer(1));
		this.addChild(component);
	}
}
