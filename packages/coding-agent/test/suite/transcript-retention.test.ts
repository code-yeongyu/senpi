import { stripVTControlCharacters } from "node:util";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	nextRenderRevision,
	resetMainScreenHistoryLines,
	ScrollView,
	type Terminal,
	Text,
	TuiAltScreen,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ExplorationTranscriptContainer } from "../../src/modes/interactive/components/exploration-transcript-container.ts";
import { ProgressiveTranscriptContainer } from "../../src/modes/interactive/components/progressive-transcript-container.ts";
import { DormantTranscriptRun } from "../../src/modes/interactive/components/transcript-run.ts";
import { explorationSurface, invoke } from "./exploration-surface-harness.ts";

const WIDTH = 120 as const;
const TURNS = 60 as const;
const HISTORY_LINES = 40 as const;

class RecordingTerminal implements Terminal {
	columns: number = WIDTH;
	rows = 30;
	kittyProtocolActive = true;
	writes: string[] = [];
	start(): void {}
	stop(): void {}
	async drainInput(): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(): void {}
	setProgress(): void {}
	get output(): string {
		return this.writes.join("");
	}
}

type Surface = Awaited<ReturnType<typeof explorationSurface>>;

function appendTurns(surface: Surface): void {
	const sessionManager = surface.harness.sessionManager;
	for (let turn = 0; turn < TURNS; turn++) {
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: `question ${turn}` }],
			timestamp: turn,
		});
		const call = {
			type: "toolCall",
			id: `call-${turn}`,
			name: "bash",
			arguments: { command: `echo ${turn}` },
		} as const;
		sessionManager.appendMessage({
			...fauxAssistantMessage(""),
			content: [{ type: "text", text: `running step ${turn}` }, call],
			stopReason: "toolUse",
		});
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: call.id,
			toolName: "bash",
			content: [{ type: "text", text: `output ${turn}` }],
			isError: false,
			timestamp: turn,
		});
		sessionManager.appendMessage({ ...fauxAssistantMessage(`answer ${turn}`), stopReason: "stop" });
	}
}

function dormantRuns(chat: Container): DormantTranscriptRun[] {
	return chat.children.filter((child): child is DormantTranscriptRun => child instanceof DormantTranscriptRun);
}

async function ticks(count: number): Promise<void> {
	for (let tick = 0; tick < count; tick++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Renders `chat` outside any frame until its whole history is back (warmed, rebuilt from the session), or fails. */
async function wholeDocument(chat: Container): Promise<string> {
	const deadline = Date.now() + 10_000;
	while (Date.now() < deadline) {
		const document = chat.render(WIDTH).map(stripVTControlCharacters).join("\n");
		if (dormantRuns(chat).length === 0 && document.includes("question 0")) return document;
		await ticks(1);
	}
	throw new Error("the transcript did not rebuild its history within 10 s");
}

async function paintMainScreen(chat: Container): Promise<{ tui: TuiMainScreen; terminal: RecordingTerminal }> {
	const terminal = new RecordingTerminal();
	const tui = new TuiMainScreen(terminal);
	tui.addChild(chat);
	tui.start();
	tui.renderNow();
	await ticks(200);
	tui.renderNow();
	return { tui, terminal };
}

/** Lays `surface`'s transcript out the way the interactive mode does in fullscreen: it ends a scroll view's document. */
function showFullscreen(surface: Surface): {
	readonly tui: TuiAltScreen;
	readonly terminal: RecordingTerminal;
	readonly document: Container;
} {
	const document = new Container();
	document.addChild(surface.chat);
	const scroll = new ScrollView(document, { follow: "end", primary: true });
	const terminal = new RecordingTerminal();
	const tui = new TuiAltScreen(terminal, false);
	tui.setLayoutRoot(scroll);
	Reflect.set(surface.mode, "renderer", tui);
	Reflect.set(surface.mode, "transcriptScrollView", scroll);
	tui.start();
	return { tui, terminal, document };
}

/**
 * The first fullscreen frame, a scroll to the top while the head is still hydrating, then the frames after the head is
 * published and after a second scroll to the top. Returns every frame's screen.
 */
async function switchAndScrollToTop(tui: TuiAltScreen): Promise<string[][]> {
	const screens: string[][] = [];
	const frame = (): void => {
		tui.renderNow();
		screens.push(tui.getScreenLines());
	};
	frame();
	tui.scrollToTop();
	frame();
	await ticks(20);
	frame();
	tui.scrollToTop();
	frame();
	await ticks(20);
	frame();
	return screens;
}

let previousHistoryLines: string | undefined;

beforeEach(() => {
	previousHistoryLines = process.env.PI_TUI_HISTORY_LINES;
	process.env.PI_TUI_HISTORY_LINES = String(HISTORY_LINES);
	resetMainScreenHistoryLines();
});

afterEach(() => {
	if (previousHistoryLines === undefined) delete process.env.PI_TUI_HISTORY_LINES;
	else process.env.PI_TUI_HISTORY_LINES = previousHistoryLines;
	resetMainScreenHistoryLines();
});

describe("transcript history above the main-screen window", () => {
	it("goes dormant after a resume, paints the same bytes, and rebuilds identical lines from the session", async () => {
		// Given: the same persisted session resumed twice, once with dormant history and once with every child kept built
		const lazy = await explorationSurface();
		const eager = await explorationSurface();
		try {
			appendTurns(lazy);
			appendTurns(eager);
			Reflect.apply(Reflect.get(eager.chat, "setMaterializer"), eager.chat, [undefined]);
			await invoke(lazy.mode, "renderInitialMessages");
			await invoke(eager.mode, "renderInitialMessages");

			// When: both are painted on the main screen with a short kept history
			const lazyFrame = await paintMainScreen(lazy.chat);
			const eagerFrame = await paintMainScreen(eager.chat);

			// Then: the history above the kept window is dormant, and the terminal received exactly the same bytes,
			// history marker included
			expect(dormantRuns(lazy.chat).length).toBeGreaterThan(0);
			expect(dormantRuns(eager.chat)).toHaveLength(0);
			expect(lazyFrame.terminal.output).toContain("earlier messages");
			expect(lazyFrame.terminal.output).toBe(eagerFrame.terminal.output);
			lazyFrame.tui.stop();
			eagerFrame.tui.stop();

			// When: the whole document is needed again
			const rebuilt = await wholeDocument(lazy.chat);

			// Then: every dormant run was rebuilt from the session entries into exactly the lines the built history shows
			expect(rebuilt).toBe(await wholeDocument(eager.chat));
		} finally {
			lazy.cleanup();
			eager.cleanup();
		}
	});
});

describe("switching from the main screen to fullscreen", () => {
	it("rebuilds every dormant run first, so every fullscreen frame, the scroll to the top and the main screen after it paint what never-dormant history paints", async () => {
		// Given: the same long session resumed on the main screen twice, once with dormant history and once kept built
		const lazy = await explorationSurface();
		const eager = await explorationSurface();
		try {
			appendTurns(lazy);
			appendTurns(eager);
			Reflect.apply(Reflect.get(eager.chat, "setMaterializer"), eager.chat, [undefined]);
			await invoke(lazy.mode, "renderInitialMessages");
			await invoke(eager.mode, "renderInitialMessages");
			const lazyMain = await paintMainScreen(lazy.chat);
			const eagerMain = await paintMainScreen(eager.chat);
			lazyMain.tui.stop();
			eagerMain.tui.stop();
			const dormantOnMainScreen = dormantRuns(lazy.chat).length;

			// When: fullscreen is chosen; the interactive mode switches once the transcript is ready for it
			let dormantAtSwitch = -1;
			await new Promise<void>((resolve) => {
				invoke(lazy.mode, "switchWhenTranscriptReady", "fullscreen", () => {
					dormantAtSwitch = dormantRuns(lazy.chat).length;
					resolve();
				});
			});

			// And: both show fullscreen and scroll to the top, once while the head is still hydrating and once after
			const lazyFullscreen = showFullscreen(lazy);
			const lazyScreens = await switchAndScrollToTop(lazyFullscreen.tui);
			const eagerFullscreen = showFullscreen(eager);
			const eagerScreens = await switchAndScrollToTop(eagerFullscreen.tui);

			// Then: the switch waited until nothing was dormant, fullscreen made nothing dormant, and every frame showed
			// exactly what the never-dormant transcript shows, down to the first question
			expect(dormantOnMainScreen).toBeGreaterThan(0);
			expect(dormantAtSwitch).toBe(0);
			expect(dormantRuns(lazy.chat)).toHaveLength(0);
			expect(lazyScreens).toStrictEqual(eagerScreens);
			expect(lazyFullscreen.terminal.output).toBe(eagerFullscreen.terminal.output);
			expect(lazyScreens.at(-1)?.join("\n")).toContain("question 0");

			// When: both leave fullscreen and paint the main screen again
			lazyFullscreen.tui.stop();
			eagerFullscreen.tui.stop();
			lazyFullscreen.document.detachAll();
			eagerFullscreen.document.detachAll();
			const lazyAfter = await paintMainScreen(lazy.chat);
			const eagerAfter = await paintMainScreen(eager.chat);

			// Then: the main screen paints the same bytes
			expect(lazyAfter.terminal.output).toBe(eagerAfter.terminal.output);
			lazyAfter.tui.stop();
			eagerAfter.tui.stop();
		} finally {
			lazy.cleanup();
			eager.cleanup();
		}
	});
});

describe("the fullscreen transcript keeps only the rows near its viewport", () => {
	function fullscreenTranscript(withViewport: boolean): {
		readonly tui: TuiAltScreen;
		readonly transcript: ExplorationTranscriptContainer;
	} {
		const document = new Container();
		const scroll = new ScrollView(document, { follow: "end", primary: true });
		const transcript = new ExplorationTranscriptContainer({
			tailBudget: 60,
			warmChunkSize: 500,
			requestRender: () => {},
			...(withViewport
				? {
						viewport: () => ({
							scrollTop: scroll.scrollTop,
							height: scroll.viewportHeight,
							followingEnd: scroll.isFollowingEnd,
						}),
					}
				: {}),
		});
		for (let index = 0; index < 600; index++) transcript.addChild(new Text(`message ${index}\nbody ${index}`, 0, 0));
		document.addChild(transcript);
		const terminal = new RecordingTerminal();
		terminal.rows = 20;
		const tui = new TuiAltScreen(terminal, false);
		tui.setLayoutRoot(scroll);
		return { tui, transcript };
	}

	it("paints the rewrapped message on the first frame even when it moved beyond the retained window", async () => {
		const surface = await explorationSurface();
		const { tui, terminal } = showFullscreen(surface);
		try {
			terminal.columns = 30;
			terminal.rows = 4;
			tui.renderNow();
			for (let i = 0; i < 600; i++) {
				surface.chat.addChild(new Text(`message ${i} one two three four five six seven eight nine ten`, 0, 0));
			}
			tui.renderNow();
			tui.scrollToTop();
			tui.scrollBy(150);
			tui.renderNow();
			const rows = () => tui.getScreenLines().map((line) => stripVTControlCharacters(line).trimEnd());
			expect(rows()[0]).toBe("message 75 one two three four");

			terminal.columns = 15;
			tui.renderNow();
			expect(rows()).toStrictEqual(["message 75 one", "two three four", "five six seven", "eight nine ten"]);

			terminal.columns = 30;
			terminal.rows = 26;
			tui.renderNow();
			expect(rows()[0]).toBe("message 75 one two three four");
			expect(rows().slice(-2)).toStrictEqual(["message 87 one two three four", "five six seven eight nine ten"]);
			expect.assert(surface.chat instanceof ExplorationTranscriptContainer);
			expect(surface.chat.transcriptFigures().retainedLines).toBeLessThan(600);
		} finally {
			tui.stop();
			surface.cleanup();
		}
	});

	/** Three frames around a hydration pause; returns the screen of each. */
	async function settle(tui: TuiAltScreen): Promise<string[][]> {
		const screens: string[][] = [];
		const frame = (): void => {
			tui.renderNow();
			screens.push(tui.getScreenLines());
		};
		frame();
		await ticks(50);
		frame();
		frame();
		return screens;
	}

	it("paints the same screen at the end and at the top while far rows keep no rendered lines", async () => {
		// Given: a 600-message transcript in fullscreen, with and without the viewport window
		const windowed = fullscreenTranscript(true);
		const reference = fullscreenTranscript(false);
		windowed.tui.start();
		reference.tui.start();
		try {
			// When: both show the end of the transcript
			const windowedEnd = await settle(windowed.tui);
			const referenceEnd = await settle(reference.tui);

			// Then: every frame's screen is identical, and the rows far above the viewport hold no rendered lines
			expect(windowedEnd).toStrictEqual(referenceEnd);
			const kept = windowed.transcript.transcriptFigures().retainedLines ?? 0;
			const all = reference.transcript.transcriptFigures().retainedLines ?? 0;
			expect(all).toBe(1200);
			expect(kept).toBeLessThan(all / 2);

			// When: both scroll to the top
			windowed.tui.scrollToTop();
			reference.tui.scrollToTop();
			const windowedTop = await settle(windowed.tui);
			const referenceTop = await settle(reference.tui);

			// Then: the first messages paint exactly as before, rendered again on demand in the very frame that scrolls
			// to them: rows that frame brings back from reserved blanks are never painted from the previous frame's rows
			expect(windowedTop.at(-1)?.join("\n")).toContain("message 0");
			expect(windowedTop).toStrictEqual(referenceTop);
		} finally {
			windowed.tui.stop();
			reference.tui.stop();
		}
	});
});

describe("far messages in fullscreen", () => {
	/** Two rows; `held` while it keeps what it rendered. */
	class HoldingMessage implements Component {
		held = false;
		private revision = nextRenderRevision();
		private label: string;
		constructor(label: string) {
			this.label = label;
		}
		setLabel(label: string): void {
			this.label = label;
			this.invalidate();
		}
		render(): string[] {
			this.held = true;
			return [this.label, ""];
		}
		invalidate(): void {
			this.held = false;
			this.revision = nextRenderRevision();
		}
		getRenderRevision(): number {
			return this.revision;
		}
	}

	it("hold no rendered output after any frame, however the frame before it came about", () => {
		const transcript = new ProgressiveTranscriptContainer({
			tailBudget: 1000,
			warmChunkSize: 1000,
			requestRender: () => {},
			viewport: () => ({
				scrollTop: view.scrollTop,
				height: view.viewportHeight,
				followingEnd: view.isFollowingEnd,
			}),
		});
		const messages = Array.from({ length: 600 }, (_, index) => new HoldingMessage(`message ${index}`));
		for (const message of messages) transcript.addChild(message);
		const view = new ScrollView(transcript, { follow: "end", primary: true });
		const tui = new TuiAltScreen(new RecordingTerminal(), false);
		tui.setLayoutRoot(view);
		tui.start();
		const frame = (step: string): void => {
			tui.renderNow();
			const top = view.scrollTop;
			const end = messages.length * 2;
			const far = messages.flatMap((message, index) => {
				const row = index * 2;
				const near = row > top - 130 && row < top + 160;
				return message.held && !near && row < end - 200 ? [index] : [];
			});
			expect(far, step).toEqual([]);
		};
		try {
			frame("first frame");
			messages.at(-1)?.setLabel("streamed");
			frame("the last message grows");
			messages[5]?.setLabel("changed far away");
			frame("a far message changes");
			messages.at(-1)?.setLabel("streamed more");
			frame("the last message grows again");
			for (const lines of [-300, -300, 200, -1200, 700]) {
				view.scrollBy(lines);
				frame(`scrolled by ${lines}`);
				messages.at(-1)?.setLabel(`streamed at ${lines}`);
				frame(`grows after a scroll by ${lines}`);
			}
			// The second render finds every message unchanged since the first.
			transcript.render(WIDTH);
			transcript.render(WIDTH);
			messages.at(-1)?.setLabel("streamed after a whole render");
			frame("rendered outside a frame");
		} finally {
			tui.stop();
		}
	});
});
