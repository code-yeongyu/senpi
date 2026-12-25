/** The same limit web_fetch has for a page. */
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

/** The text of an engine's response, read only up to the size limit. */
export async function readResponseBody(response: Response): Promise<string> {
	if (response.body === null) return "";
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	for await (const chunk of response.body) {
		bytes += chunk.byteLength;
		if (bytes > MAX_RESPONSE_BYTES) throw new Error("Search response is larger than 5 MB");
		text += decoder.decode(chunk, { stream: true });
	}
	return text + decoder.decode();
}
