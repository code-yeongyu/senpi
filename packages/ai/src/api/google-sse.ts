export async function* readSseEvents<T>(body: ReadableStream<Uint8Array>): AsyncGenerator<T> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	try {
		while (true) {
			const { done, value } = await reader.read();
			buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
			let boundary = /\r\n\r\n|\n\n|\r\r/u.exec(buffer);
			while (boundary) {
				const event = parseSseEvent<T>(buffer.slice(0, boundary.index));
				buffer = buffer.slice(boundary.index + boundary[0].length);
				if (event) yield event;
				boundary = /\r\n\r\n|\n\n|\r\r/u.exec(buffer);
			}
			if (done) break;
		}
		const tail = parseSseEvent<T>(buffer);
		if (tail) yield tail;
	} finally {
		reader.releaseLock();
	}
}

function parseSseEvent<T>(raw: string): T | undefined {
	const data = raw
		.split(/\r\n|\r|\n/u)
		.filter((line) => line.startsWith("data:"))
		.map((line) => line.slice(5).trimStart())
		.join("\n")
		.trim();
	// Google sends `[DONE]` after `interaction.completed`.
	if (!data || data === "[DONE]") return undefined;
	return JSON.parse(data);
}
