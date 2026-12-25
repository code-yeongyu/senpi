/** The same limit web_fetch has for a page. */
const MAX_PAGE_BYTES = 5 * 1024 * 1024;

/** The text of a results page, read only up to the size limit. */
export async function readPageBody(response: Response): Promise<string> {
	if (response.body === null) return "";
	const decoder = new TextDecoder();
	let bytes = 0;
	let text = "";
	for await (const chunk of response.body) {
		bytes += chunk.byteLength;
		if (bytes > MAX_PAGE_BYTES) throw new Error("Results page is larger than 5 MB");
		text += decoder.decode(chunk, { stream: true });
	}
	return text + decoder.decode();
}
