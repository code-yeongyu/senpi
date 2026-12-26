import { createHash } from "node:crypto";
import type { InputContent } from "@earendil-works/pi-ai";

export const IMAGE_ELISION_PLACEHOLDER =
	"[Image elided: an older image was removed to keep the request within the provider's size limit. Re-read the source file if you need to view it again.]";

const IMAGE_ID_LENGTH = 12;
const ID_SUFFIX = new RegExp(`^ \\(image ids?: ([0-9a-f]{${IMAGE_ID_LENGTH}}(?:, [0-9a-f]{${IMAGE_ID_LENGTH}})*)\\)$`);

export function imageContentId(data: string): string {
	return createHash("sha256").update(data).digest("hex").slice(0, IMAGE_ID_LENGTH);
}

export function elisionPlaceholderText(ids: readonly string[]): string {
	const label = ids.length === 1 ? "id" : "ids";
	return `${IMAGE_ELISION_PLACEHOLDER} (image ${label}: ${ids.join(", ")})`;
}

export function elidedImageIds(text: string): readonly string[] | undefined {
	if (!text.startsWith(IMAGE_ELISION_PLACEHOLDER)) return undefined;
	const match = ID_SUFFIX.exec(text.slice(IMAGE_ELISION_PLACEHOLDER.length));
	return match?.[1]?.split(", ");
}

/** Put one placeholder in place of each run of blocks whose image `elidedImageData` returns. */
export function replaceImageRuns<T>(
	content: readonly T[],
	elidedImageData: (block: T, blockIndex: number) => string | undefined,
	placeholder: (ids: readonly string[]) => T,
): T[] {
	const replaced: T[] = [];
	let pending: string[] = [];
	const flush = () => {
		if (pending.length > 0) replaced.push(placeholder(pending));
		pending = [];
	};
	content.forEach((block, blockIndex) => {
		const data = elidedImageData(block, blockIndex);
		if (data !== undefined) {
			pending.push(imageContentId(data));
			return;
		}
		flush();
		replaced.push(block);
	});
	flush();
	return replaced;
}

/** Placeholder ids let the subscription lane's sent-stream digest match a placeholder to the image it replaced (senpi#2768). */
export function replaceElidedImages(
	content: readonly InputContent[],
	isElided: (blockIndex: number) => boolean,
): InputContent[] {
	return replaceImageRuns<InputContent>(
		content,
		(block, blockIndex) => (block.type === "image" && isElided(blockIndex) ? block.data : undefined),
		(ids) => ({ type: "text", text: elisionPlaceholderText(ids) }),
	);
}
