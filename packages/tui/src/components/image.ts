import { BoundedCache } from "../bounded-cache.ts";
import {
	allocateImageId,
	buildKittyPlaceholderRows,
	getCapabilities,
	getCellDimensions,
	getImageDimensions,
	type ImageDimensions,
	imageFallback,
	renderedImageCellSize,
	renderImage,
	type TerminalCapabilities,
} from "../terminal-image.ts";
import type { Component } from "../tui.ts";
import { truncateToWidth } from "../utils.ts";

interface CachedImageRender {
	readonly lines: string[];
	readonly width: number;
	readonly capabilities: TerminalCapabilities;
}

const renderedImages = new BoundedCache<number, CachedImageRender>({
	name: "image.rendered-lines",
	maxEntries: 16,
	maxBytes: 8 * 1024 * 1024,
	maxEntryBytes: 4 * 1024 * 1024,
	sizeOf: (_key, entry) => entry.lines.reduce((sum, line) => sum + line.length * 2, 0),
});
let nextImageCacheKey = 1;

export interface ImageTheme {
	fallbackColor: (str: string) => string;
}

export interface ImageOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	filename?: string;
	/** Kitty image ID. If provided, reuses this ID (for animations/updates). */
	imageId?: number;
	/** The pixels the image is laid out for, when they are not its own (`ImageRenderOptions.layoutDimensions`). */
	layoutDimensions?: ImageDimensions;
}

/** The cell box an `Image` fits its picture in at a render width. */
function imageBox(width: number, options: ImageOptions): { maxWidthCells: number; maxHeightCells: number } {
	const maxWidthCells = Math.max(1, Math.min(width - 2, options.maxWidthCells ?? 60));
	const cell = getCellDimensions();
	const defaultMaxHeight = Math.max(1, Math.ceil((maxWidthCells * cell.widthPx) / cell.heightPx));
	return { maxWidthCells, maxHeightCells: options.maxHeightCells ?? defaultMaxHeight };
}

/** Rows an `Image` of these dimensions takes at `width`: what holds its place while its data is not there yet. */
export function imageRows(dimensions: ImageDimensions, width: number, options: ImageOptions = {}): number {
	return getCapabilities().images ? renderedImageCellSize(dimensions, imageBox(width, options)).rows : 1;
}

/**
 * The rows an `Image` of these dimensions takes at `width`, without its data: Kitty placeholder cells, which show the
 * picture once an `Image` with the same id is painted. Only where `kittyUnicodePlaceholders` is on.
 */
export function imagePlaceholderRows(
	dimensions: ImageDimensions,
	width: number,
	imageId: number,
	options: ImageOptions = {},
): string[] {
	return buildKittyPlaceholderRows(imageId, renderedImageCellSize(dimensions, imageBox(width, options)));
}

export class Image implements Component {
	private base64Data: string;
	private mimeType: string;
	private dimensions: ImageDimensions;
	private theme: ImageTheme;
	private options: ImageOptions;
	private imageId?: number;

	private readonly cacheKey = nextImageCacheKey++;

	constructor(
		base64Data: string,
		mimeType: string,
		theme: ImageTheme,
		options: ImageOptions = {},
		dimensions?: ImageDimensions,
	) {
		this.base64Data = base64Data;
		this.mimeType = mimeType;
		this.theme = theme;
		this.options = options;
		this.dimensions = dimensions || getImageDimensions(base64Data, mimeType) || { widthPx: 800, heightPx: 600 };
		this.imageId = options.imageId;
	}

	/** Get the Kitty image ID used by this image (if any). */
	getImageId(): number | undefined {
		return this.imageId;
	}

	invalidate(): void {
		renderedImages.delete(this.cacheKey);
	}

	dispose(): void {
		renderedImages.delete(this.cacheKey);
		this.base64Data = "";
	}

	render(width: number): string[] {
		const caps = getCapabilities();
		const cached = renderedImages.get(this.cacheKey);
		if (cached && cached.width === width && cached.capabilities === caps) {
			return cached.lines;
		}

		const box = imageBox(width, this.options);

		let lines: string[];

		if (caps.images) {
			if (caps.images === "kitty" && this.imageId === undefined) {
				this.imageId = allocateImageId();
			}
			const result = renderImage(this.base64Data, this.dimensions, {
				...box,
				imageId: this.imageId,
				moveCursor: false,
				layoutDimensions: this.options.layoutDimensions,
			});

			if (result) {
				// Store the image ID for later cleanup
				if (result.imageId) {
					this.imageId = result.imageId;
				}

				if (caps.images === "kitty" && result.lines) {
					// Unicode placeholder placement: each row is a
					// real text line of placeholder cells; the first row also carries
					// the virtual-placement transmission.
					lines = result.lines;
				} else if (caps.images === "kitty") {
					// For Kitty: C=1 prevents cursor movement.
					// Don't need the cursor movement.
					lines = [result.sequence];

					// Return `rows` lines so TUI accounts for image height.
					for (let i = 0; i < result.rows - 1; i++) {
						lines.push("");
					}
				} else {
					// Return `rows` lines so TUI accounts for image height.
					// First (rows-1) lines are empty and cleared before the image is drawn.
					// Last line: move cursor back up, draw the image, then move back down
					// so TUI cursor accounting stays inside the scroll area.
					lines = [];
					for (let i = 0; i < result.rows - 1; i++) {
						lines.push("");
					}
					const rowOffset = result.rows - 1;
					const moveUp = rowOffset > 0 ? `\x1b[${rowOffset}A` : "";
					lines.push(moveUp + result.sequence);
				}
			} else {
				const fallback = imageFallback(this.mimeType, this.dimensions, this.options.filename);
				lines = [truncateToWidth(this.theme.fallbackColor(fallback), width)];
			}
		} else {
			const fallback = imageFallback(this.mimeType, this.dimensions, this.options.filename);
			lines = [truncateToWidth(this.theme.fallbackColor(fallback), width)];
		}

		renderedImages.set(this.cacheKey, { lines, width, capabilities: caps });

		return lines;
	}
}
