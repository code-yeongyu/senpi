import { randomFillSync } from "node:crypto";
import { crc32, deflateSync } from "node:zlib";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { boundedCacheTotals, resetCapabilitiesCache, setCapabilities, Text, type TUI } from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INTERRUPTED_WITHOUT_RESULT } from "../../../src/modes/interactive/aborted-error-label.ts";
import { HeldRows } from "../../../src/modes/interactive/components/held-rows.ts";
import { StoredImagePreview } from "../../../src/modes/interactive/components/image-preview-store.ts";
import { ToolExecutionComponent } from "../../../src/modes/interactive/components/tool-execution.ts";
import { explorationSurface, invoke } from "../exploration-surface-harness.ts";

// senpi#10277: a read that never got its result kept its group animating for good, and every frame of an open group
// whose pictures outgrow the 16 MB line cache read all of them from disk again.
const PICTURES = 126;
const WINDOW_MS = 4000;

function png(width: number, height: number): string {
	const chunk = (type: string, body: Buffer): Buffer => {
		const head = Buffer.alloc(8);
		head.writeUInt32BE(body.length, 0);
		head.write(type, 4, "ascii");
		const sum = Buffer.alloc(4);
		sum.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), body])), 0);
		return Buffer.concat([head, body, sum]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	const pixels = randomFillSync(Buffer.alloc((width + 1) * height));
	for (let row = 0; row < height; row++) pixels[row * (width + 1)] = 0;
	return Buffer.concat([
		Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(pixels, { level: 1 })),
		chunk("IEND", Buffer.alloc(0)),
	]).toString("base64");
}

// Noise, and small enough to be its own preview: 126 of them draw about 50 MB of rows without an image worker.
const picture = png(400, 400);
const otherPicture = png(40, 40);
const pictureResult = (data: string) => ({
	content: [
		{ type: "text" as const, text: "Read image file" },
		{ type: "image" as const, data, mimeType: "image/png" },
	],
});
const call = (id: string) => ({ toolCallId: id, toolName: "read", args: { path: `/shots/${id}.png` } });
const unfinished = (id: string) => ({
	...fauxAssistantMessage(""),
	content: [{ type: "toolCall" as const, id, name: "read", arguments: { path: "/slow/file.txt" } }],
	stopReason: "toolUse" as const,
});

type Surface = Awaited<ReturnType<typeof explorationSurface>>;

async function openGroup(surface: Surface, pictures = PICTURES): Promise<void> {
	await surface.event({ type: "agent_start" });
	for (let index = 0; index < pictures; index++) {
		await surface.event({ type: "tool_execution_start", ...call(`shot-${index}`) });
		await surface.event({
			type: "tool_execution_end",
			...call(`shot-${index}`),
			result: pictureResult(picture),
			isError: false,
		});
	}
	await surface.event({ type: "tool_execution_start", ...call("slow") });
}

/** Paints the transcript for every frame it asks for during the window. */
function watch(surface: Surface, width = 120) {
	const reads = vi.spyOn(StoredImagePreview.prototype, "base64");
	const ui: TUI = Reflect.get(surface.mode, "ui");
	let frames = 0;
	surface.chat.render(width);
	const readsOfFirstFrame = reads.mock.calls.length;
	const request = vi.spyOn(ui, "requestRender").mockImplementation(() => {
		frames++;
		surface.chat.render(width);
	});
	vi.advanceTimersByTime(WINDOW_MS);
	request.mockRestore();
	const result = { frames, readsOfFirstFrame, reads: reads.mock.calls.length - readsOfFirstFrame };
	reads.mockRestore();
	return result;
}

const picturesDrawn = (surface: Surface, width = 120): number =>
	surface.chat.render(width).filter((line) => line.includes("\x1b_G")).length;

describe("pictures next to a call without a result (senpi#10277)", () => {
	let surface: Surface;

	beforeEach(async () => {
		surface = await explorationSurface();
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		Reflect.set(surface.mode, "toolOutputExpanded", true);
		vi.useFakeTimers();
	});
	afterEach(() => {
		surface.cleanup();
		vi.useRealTimers();
		resetCapabilitiesCache();
	});

	it("shows the call of a resumed transcript as interrupted and asks for no frame", () => {
		invoke(surface.mode, "renderSessionItems", [unfinished("slow")]);

		expect(surface.text()).toContain("Explored · 1 failed");
		expect(surface.text()).toContain(INTERRUPTED_WITHOUT_RESULT);
		expect(watch(surface)).toEqual({ frames: 0, readsOfFirstFrame: 0, reads: 0 });
	});

	it("ends a call left open by agent_end, keeps its partial output and asks for no frame", async () => {
		await openGroup(surface);
		await surface.event({
			type: "tool_execution_update",
			...call("slow"),
			partialResult: { content: [{ type: "text", text: "PARTIAL" }] },
		});
		await surface.event({ type: "agent_end", messages: [], willRetry: false });

		expect(surface.text()).toContain("PARTIAL");
		expect(surface.text()).toContain(INTERRUPTED_WITHOUT_RESULT);
		expect(watch(surface)).toMatchObject({ frames: 0, reads: 0 });
		expect(picturesDrawn(surface)).toBe(PICTURES);
	});

	it("leaves a replayed call open while the run is active, and ends it once the session is idle", async () => {
		const streaming = vi.spyOn(surface.harness.session, "isStreaming", "get").mockReturnValue(true);
		invoke(surface.mode, "renderSessionItems", [unfinished("arrives"), unfinished("lost")]);
		await surface.event({
			type: "tool_execution_end",
			...call("arrives"),
			result: { content: [{ type: "text", text: "LIVE RESULT" }] },
			isError: false,
		});
		expect(surface.text()).toContain("LIVE RESULT");
		expect(surface.text()).toContain("Exploring");

		streaming.mockReturnValue(false);
		await surface.event({ type: "agent_idle" });
		expect(surface.text()).toContain("Explored · 1 failed");
	});

	it("takes a result still queued when the transcript is rebuilt as the run ends", async () => {
		await surface.event({ type: "agent_start" });
		await surface.event({ type: "tool_execution_start", ...call("slow") });
		// The session has ended the run; the screen has not applied the run's last events yet.
		expect(surface.harness.session.isStreaming).toBe(false);
		surface.chat.clear();
		invoke(surface.mode, "renderSessionItems", [unfinished("slow")]);
		await surface.event({
			type: "tool_execution_end",
			...call("slow"),
			result: { content: [{ type: "text", text: "QUEUED RESULT" }] },
			isError: false,
		});
		await surface.event({ type: "agent_end", messages: [], willRetry: false });
		await surface.event({ type: "agent_idle" });

		expect(surface.text()).toContain("QUEUED RESULT");
		expect(surface.text()).not.toContain(INTERRUPTED_WITHOUT_RESULT);
		expect(surface.chat.children.filter((child) => child instanceof ToolExecutionComponent)).toHaveLength(1);
	});

	it("ends a call that a rebuild during the wait for a retry left open", async () => {
		await surface.event({ type: "agent_start" });
		await surface.event({ type: "agent_end", messages: [], willRetry: true });
		surface.chat.clear();
		invoke(surface.mode, "renderSessionItems", [unfinished("slow")]);

		await surface.event({ type: "agent_start" });

		expect(surface.text()).toContain(INTERRUPTED_WITHOUT_RESULT);
		expect(watch(surface)).toEqual({ frames: 0, readsOfFirstFrame: 0, reads: 0 });
	});

	it("reads no picture again while a call is really running", async () => {
		await openGroup(surface);

		const seen = watch(surface);

		expect(seen.frames).toBeGreaterThan(10);
		expect(seen.reads).toBe(0);
		expect(picturesDrawn(surface)).toBe(PICTURES);
		expect(surface.text()).toContain("Exploring");
	});

	it("draws a changed picture, width and image setting anew while a call is running", async () => {
		await openGroup(surface, 3);
		const before = surface.chat.render(120).join("\n");
		const first = surface.chat.children.find((child) => child instanceof ToolExecutionComponent);
		if (!first) throw new Error("no card");

		first.updateResult({ ...pictureResult(otherPicture), isError: false });
		const changed = surface.chat.render(120).join("\n");
		expect(changed).toContain(otherPicture.slice(0, 200));
		expect(changed).not.toBe(before);

		expect(watch(surface, 40).readsOfFirstFrame).toBe(3);
		first.setShowImages(false);
		expect(picturesDrawn(surface, 40)).toBe(2);
	});

	it("gives up the rows of a card that leaves the group while another call is running", async () => {
		await surface.event({ type: "agent_start" });
		await surface.event({ type: "tool_execution_start", ...call("slow") });
		await surface.event({ type: "tool_execution_start", ...call("shot") });
		await surface.event({
			type: "tool_execution_end",
			...call("shot"),
			result: pictureResult(picture),
			isError: false,
		});
		// Held rows are outside the shared cache, and a card that is no longer held goes back to it.
		const sharedBytes = () =>
			boundedCacheTotals().find(({ name }) => name === "tool-execution.rendered-lines")?.bytes ?? 0;
		surface.chat.render(120);
		const whileHeld = sharedBytes();

		surface.chat.children.splice(-1, 0, new Text("Visible boundary", 0, 0));
		expect(picturesDrawn(surface)).toBe(1);

		expect(sharedBytes() - whileHeld).toBeGreaterThan(picture.length);
	});

	it("reads the pictures of one spinning card once", () => {
		const ui: TUI = Reflect.get(surface.mode, "ui");
		const card = new ToolExecutionComponent("custom_tool", "card", {}, {}, undefined, ui, "/");
		surface.chat.addChild(card);
		const progress = { progress: { startedAt: Date.now() } };
		card.updateResult({ ...pictureResult(picture), details: progress, isError: false }, true);

		const seen = watch(surface);
		expect(seen.frames).toBeGreaterThan(10);
		expect(seen.reads).toBe(0);

		card.updateResult({ ...pictureResult(otherPicture), details: progress, isError: false }, true);
		expect(surface.chat.render(120).join("\n")).toContain(otherPicture.slice(0, 200));
	});
});

describe("held rows (senpi#10277)", () => {
	it("refuses rows past 128 MiB, keeps the ones it holds and gives released room back", () => {
		// 80 MiB by the 2-bytes-per-unit estimate; both line sets share the one string.
		const line = "x".repeat(40 * 1024 * 1024);
		const first = new HeldRows();
		const second = new HeldRows();
		try {
			expect(first.hold(80, "a", [line])).toBe(true);
			expect(second.hold(80, "b", [line])).toBe(false);
			expect(first.read(80, "a")).toEqual([line]);
			expect(second.read(80, "b")).toBeUndefined();
			expect(second.hold(80, line, [])).toBe(false);
			first.release();
			expect(second.hold(80, "b", [line])).toBe(true);
		} finally {
			first.release();
			second.release();
		}
	});
});
