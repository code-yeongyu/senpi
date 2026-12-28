import type { InputContent, ModelImageResizeOptions } from "@earendil-works/pi-ai";
import { processImage } from "./image-process.ts";
import { resizeLimits } from "./image-resize-core.ts";

export type ToolResultContent = InputContent;

export interface NormalizeToolResultImagesOptions {
	/** Whether oversized images are resized to inline provider limits. Default: true */
	autoResizeImages?: boolean;
	/** Model-specific resize profile. Uses the conservative built-in defaults when omitted. */
	resizeOptions?: ModelImageResizeOptions;
}

const NOT_BASE64 = /[^A-Za-z0-9+/]/;

/** Whether `data` is the base64 text its own bytes encode to: decoding and encoding it again gives the same string. */
function isCanonicalBase64(data: string): boolean {
	if (data.length === 0 || data.length % 4 !== 0) return false;
	const end = data.search(NOT_BASE64);
	if (end !== -1 && data.slice(end) !== "=" && data.slice(end) !== "==") return false;
	const tail = data.slice(-4);
	return Buffer.from(tail, "base64").toString("base64") === tail;
}

function isInlineMimeType(mimeType: string): boolean {
	return (
		mimeType === "image/png" || mimeType === "image/jpeg" || mimeType === "image/gif" || mimeType === "image/webp"
	);
}

/**
 * Whether normalizing `block` hands it back as it is, told from its text and its first 24 bytes.
 *
 * A screenshot within the limits came back unchanged, but only after its megabytes were decoded from base64, copied
 * to a worker, decoded to pixels there (60 MB for a 1467x2000 picture) and encoded to base64 again to be compared.
 * That is every image a tool returns, and the `read` tool's images a second time. The answer is known beforehand
 * when the type is one sent inline, the text is canonical base64 (so encoding its bytes gives the same string) and,
 * with resizing on, the bytes are a PNG whose header puts it within the limits: a PNG carries no orientation that
 * would swap its sides, and one the decoder refuses is kept as it is too.
 */
function staysAsItIs(
	block: Extract<ToolResultContent, { type: "image" }>,
	autoResizeImages: boolean,
	resizeOptions: ModelImageResizeOptions | undefined,
): boolean {
	if (!isInlineMimeType(block.mimeType) || !isCanonicalBase64(block.data)) return false;
	if (!autoResizeImages) return true;
	const header = Buffer.from(block.data.slice(0, 32), "base64");
	const isPng =
		header.length === 24 &&
		header.readUInt32BE(0) === 0x89504e47 &&
		header.readUInt32BE(4) === 0x0d0a1a0a &&
		header.readUInt32BE(12) === 0x49484452;
	if (!isPng) return false;
	const limits = resizeLimits(resizeOptions);
	return (
		header.readUInt32BE(16) <= limits.maxWidth &&
		header.readUInt32BE(20) <= limits.maxHeight &&
		block.data.length < limits.maxBytes
	);
}

/**
 * Normalize image blocks returned by tool results.
 *
 * The `read` tool and `@file` CLI attachments run their images through `processImage`, but tools
 * that produce images themselves (extensions, MCP bridges, screenshot tools) hand back arbitrary
 * base64 payloads that go straight into session history and every subsequent provider request.
 * Oversized images make the provider reject the whole conversation, not just the offending turn,
 * so normalize them once as they enter history.
 *
 * Returns the original array when nothing changed so callers can skip rewriting the result.
 */
export async function normalizeToolResultImages(
	content: ToolResultContent[],
	options?: NormalizeToolResultImagesOptions,
): Promise<ToolResultContent[]> {
	if (!content.some((block) => block.type === "image")) {
		return content;
	}

	const autoResizeImages = options?.autoResizeImages ?? true;
	const normalized: ToolResultContent[] = [];
	let changed = false;

	for (const block of content) {
		if (block.type !== "image" || staysAsItIs(block, autoResizeImages, options?.resizeOptions)) {
			normalized.push(block);
			continue;
		}

		const processed = await processImage(Buffer.from(block.data, "base64"), block.mimeType, {
			autoResizeImages,
			resizeOptions: options?.resizeOptions,
		});
		if (!processed.ok) {
			// Unlike `read`, keep the original block. The tool already produced this image and the
			// failure may just be an unavailable image backend, so passing it through preserves the
			// behavior tools have today instead of silently deleting their output.
			normalized.push(block);
			continue;
		}

		if (processed.data === block.data && processed.mimeType === block.mimeType && processed.hints.length === 0) {
			normalized.push(block);
			continue;
		}

		normalized.push({ type: "image", data: processed.data, mimeType: processed.mimeType });
		if (processed.hints.length > 0) {
			normalized.push({ type: "text", text: processed.hints.join("\n") });
		}
		changed = true;
	}

	return changed ? normalized : content;
}
