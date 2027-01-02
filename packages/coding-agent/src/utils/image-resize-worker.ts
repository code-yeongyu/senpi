import { parentPort } from "node:worker_threads";
import {
	type ImagePreview,
	type ImagePreviewBox,
	type ImageResizeOptions,
	type ResizedImage,
	renderImagePreviewInProcess,
	resizeImageInProcess,
} from "./image-resize-core.ts";
import { downscalePng } from "./png-downscale.ts";

interface ResizeImageWorkerRequest {
	inputBytes: Uint8Array;
	mimeType: string;
	options?: ImageResizeOptions;
	/** Asks for a preview no larger than this box instead of a resize. */
	previewBox?: ImagePreviewBox;
}

interface ResizeImageWorkerResponse {
	result?: ResizedImage | null;
	preview?: ImagePreview | null;
	error?: string;
}

function isResizeImageWorkerRequest(value: unknown): value is ResizeImageWorkerRequest {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return record.inputBytes instanceof Uint8Array && typeof record.mimeType === "string";
}

const port = parentPort;
if (!port) {
	throw new Error("image resize worker requires parentPort");
}

// A resize ends its worker after one answer; a run of previews keeps asking the same one.
port.on("message", (message: unknown) => {
	void (async () => {
		try {
			if (!isResizeImageWorkerRequest(message)) {
				throw new Error("Invalid image resize worker request");
			}
			const response: ResizeImageWorkerResponse = message.previewBox
				? {
						preview:
							(await downscalePng(message.inputBytes, message.previewBox)) ??
							(await renderImagePreviewInProcess(message.inputBytes, message.previewBox)),
					}
				: { result: await resizeImageInProcess(message.inputBytes, message.mimeType, message.options) };
			port.postMessage(response);
		} catch (error) {
			const response: ResizeImageWorkerResponse = {
				error: error instanceof Error ? error.message : String(error),
			};
			port.postMessage(response);
		}
	})();
});
