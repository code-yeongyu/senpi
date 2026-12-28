/**
 * Process @file CLI arguments into text content and image attachments
 */

import { access, readFile, stat, realpath } from "node:fs/promises";
import type { ImageContent } from "@earendil-works/pi-ai";
import chalk from "chalk";
import { resolve, relative, isAbsolute, sep } from "path";
import { resolveReadPath } from "../core/tools/path-utils.ts";
import { mediaMimeType, mediaPart, type PromptMedia } from "../core/tools/media-file.ts";
import { processImage } from "../utils/image-process.ts";
import { detectSupportedImageMimeTypeFromFile } from "../utils/mime.ts";
import { stripBom } from "../utils/text.ts";

export interface ProcessedFiles {
	text: string;
	images: ImageContent[];
	content: PromptMedia[];
}

export interface ProcessFileOptions {
	/** Whether to auto-resize images. Default: true */
	autoResizeImages?: boolean;
}

/** Only local editor submissions can attach workspace files, never RPC or replayed text. */
export async function mentionedMedia(text: string, cwd: string): Promise<PromptMedia[]> {
	const parts: PromptMedia[] = [];
	const seen = new Set<string>();
	for (const match of text.matchAll(/(?:^|\s)@(?:"([^"\n]+)"|([^\s"]+))(?=\s|$)/g)) {
		const name = match[1] ?? match[2];
		const mimeType = mediaMimeType(name);
		if (!mimeType) continue;
		const path = await realpath(resolve(cwd, name));
		const local = relative(await realpath(cwd), path);
		if (isAbsolute(local) || local.startsWith(`..${sep}`) || local === "..")
			throw new Error("Media mention outside the workspace");
		if (seen.has(path)) continue;
		seen.add(path);
		const info = await stat(path);
		if (!info.isFile() || info.size > 100 * 1024 * 1024) throw new Error("Expected a media file up to 100 MiB.");
		parts.push(mediaPart(mimeType, await readFile(path)));
	}
	return parts;
}

/** Process @file arguments into text content and image attachments */
export async function processFileArguments(fileArgs: string[], options?: ProcessFileOptions): Promise<ProcessedFiles> {
	const autoResizeImages = options?.autoResizeImages ?? true;
	let text = "";
	const images: ImageContent[] = [];
	const media: PromptMedia[] = [];

	for (const fileArg of fileArgs) {
		// Expand and resolve path (handles ~ expansion and macOS screenshot Unicode spaces)
		const absolutePath = resolve(resolveReadPath(fileArg, process.cwd()));

		// Check if file exists
		try {
			await access(absolutePath);
		} catch {
			console.error(chalk.red(`Error: File not found: ${absolutePath}`));
			process.exit(1);
		}

		// Check if file is empty
		const stats = await stat(absolutePath);
		if (stats.size === 0) {
			// Skip empty files
			continue;
		}

		const mimeType = await detectSupportedImageMimeTypeFromFile(absolutePath);

		const mediaType = mediaMimeType(absolutePath);
		if (!mimeType && mediaType) {
			if (!stats.isFile() || stats.size > 100 * 1024 * 1024) throw new Error("Expected a media file up to 100 MiB.");
			media.push(mediaPart(mediaType, await readFile(absolutePath)));
			text += `<file name="${absolutePath}"></file>\n`;
		} else if (mimeType) {
			// Handle image file
			const content = await readFile(absolutePath);
			const processed = await processImage(content, mimeType, { autoResizeImages });

			if (!processed.ok) {
				text += `<file name="${absolutePath}">${processed.message}</file>\n`;
				continue;
			}

			const attachment: ImageContent = {
				type: "image",
				mimeType: processed.mimeType,
				data: processed.data,
			};
			images.push(attachment);

			// Add text reference to image with optional processing hints
			if (processed.hints.length > 0) {
				text += `<file name="${absolutePath}">${processed.hints.join("\n")}</file>\n`;
			} else {
				text += `<file name="${absolutePath}"></file>\n`;
			}
		} else {
			// Handle text file
			try {
				const content = stripBom(await readFile(absolutePath, "utf-8"));
				text += `<file name="${absolutePath}">\n${content}\n</file>\n`;
			} catch (error: unknown) {
				const message = error instanceof Error ? error.message : String(error);
				console.error(chalk.red(`Error: Could not read file ${absolutePath}: ${message}`));
				process.exit(1);
			}
		}
	}

	return { text, images, content: media };
}
