import type { AudioContent, VideoContent } from "@earendil-works/pi-ai";
import { encodeBase64 } from "./encoding.ts";

export type PromptMedia = AudioContent | VideoContent;

const formats: Readonly<Record<string, string>> = Object.freeze({
	wav: "audio/wav",
	mp3: "audio/mpeg",
	flac: "audio/flac",
	m4a: "audio/mp4",
	ogg: "audio/ogg",
	opus: "audio/opus",
	aac: "audio/aac",
	mp4: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm",
	mkv: "video/x-matroska",
	mpeg: "video/mpeg",
	mpg: "video/mpeg",
	avi: "video/x-msvideo",
	flv: "video/x-flv",
	"3gp": "video/3gpp",
});

export function mediaMimeType(path: string): string | undefined {
	const suffix = /\.([a-z0-9]+)$/i.exec(path)?.[1]?.toLowerCase();
	return suffix && Object.hasOwn(formats, suffix) ? formats[suffix] : undefined;
}

export function mediaPart(mimeType: string, bytes: Uint8Array): PromptMedia {
	if (!bytes.length || bytes.length > 100 * 1024 * 1024)
		throw new Error("Expected a non-empty media file up to 100 MiB.");
	return { type: mimeType.startsWith("audio/") ? "audio" : "video", mimeType, data: encodeBase64(bytes) };
}
