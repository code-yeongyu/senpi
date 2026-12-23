import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { type Context, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { createHarness, type Harness } from "../harness.ts";

// senpi#9506: an idle session moves its long strings to blob files. When those files are gone, the next request must
// still carry the saved picture, and never the internal token that stands for it.

const PICTURE = Buffer.from(Array.from({ length: 60_000 }, (_, index) => (index * 31 + (index >> 8)) % 256)).toString(
	"base64",
);
const harnesses: Harness[] = [];

afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
});

const pictures = (context: Context): string[] =>
	context.messages.flatMap((message) =>
		typeof message.content === "string"
			? []
			: message.content.flatMap((part) => (part.type === "image" ? [part.data] : [])),
	);

/** A session that saw one picture and went idle, with every long string on disk only. */
async function idleSessionWithPicture() {
	const screenshot: AgentTool = {
		name: "screenshot",
		label: "Screenshot",
		description: "Take a screenshot",
		parameters: Type.Object({}),
		execute: async () => ({ content: [{ type: "image", mimeType: "image/png", data: PICTURE }], details: {} }),
	};
	const harness = await createHarness({ persistSession: true, tools: [screenshot] });
	harnesses.push(harness);
	const { session } = harness;
	harness.setResponses([
		fauxAssistantMessage(fauxToolCall("screenshot", {}), { stopReason: "toolUse" }),
		fauxAssistantMessage("seen"),
	]);
	await session.prompt("take a picture");
	await session.waitForIdle();
	const store = session.sessionManager.getResidentStore();
	session.releaseSettledSessionMemory({ aggressive: true });
	await store.whenSpillsSettled();
	const blobsDir = store.resolvedBlobsDir();
	if (blobsDir === undefined || !existsSync(blobsDir)) throw new Error("the picture was not moved to a blob file");
	const nextRequest = async (): Promise<Context> => {
		let sent: Context | undefined;
		harness.setResponses([
			(context) => {
				sent = structuredClone(context);
				return fauxAssistantMessage("still here");
			},
		]);
		await session.prompt("what was in the picture?");
		await session.waitForIdle();
		if (sent === undefined) throw new Error("no request was sent");
		return sent;
	};
	return { session, blobsDir, nextRequest };
}

describe("a picture whose blob file is gone (senpi#9506)", () => {
	it("is sent as saved after an extension reload", async () => {
		const { session, nextRequest } = await idleSessionWithPicture();
		expect(await session.reload()).toMatchObject({ cancelled: false });
		expect(pictures(await nextRequest())).toEqual([PICTURE]);
	});

	it("is sent as saved after another process opened and closed the session", async () => {
		const { session, nextRequest } = await idleSessionWithPicture();
		const manager = pathToFileURL(resolve(import.meta.dirname, "../../../src/core/session-manager.ts")).href;
		execFileSync(process.execPath, [
			"--input-type=module",
			"--eval",
			`import { SessionManager } from ${JSON.stringify(manager)}; SessionManager.open(${JSON.stringify(session.sessionFile)}).dispose();`,
		]);
		expect(pictures(await nextRequest())).toEqual([PICTURE]);
	});

	it("is read from the session file", async () => {
		const { blobsDir, nextRequest } = await idleSessionWithPicture();
		rmSync(blobsDir, { recursive: true });
		expect(pictures(await nextRequest())).toEqual([PICTURE]);
	});

	it("is replaced by a note when the session file cannot give it back either", async () => {
		const { session, blobsDir, nextRequest } = await idleSessionWithPicture();
		rmSync(blobsDir, { recursive: true });
		const file = session.sessionFile;
		if (file === undefined) throw new Error("the session has no file");
		writeFileSync(file, readFileSync(file, "utf8").replaceAll(PICTURE, "AAAA"));
		const request = await nextRequest();
		expect(pictures(request)).toEqual([]);
		expect(JSON.stringify(request.messages)).toContain("A picture was here");
		expect(JSON.stringify(request.messages)).not.toContain("senpi-resident-string");
	});
});
