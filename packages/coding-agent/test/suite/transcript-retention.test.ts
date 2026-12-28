import { stripVTControlCharacters } from "node:util";
import {
	type AssistantMessage,
	fauxAssistantMessage,
	type ToolCall,
	type ToolResultMessage,
	type UserMessage,
} from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	getCapabilities,
	isImageLine,
	nextRenderRevision,
	renderImage,
	resetMainScreenHistoryLines,
	ScrollView,
	setCapabilities,
	type Terminal,
	Text,
	TuiAltScreen,
	TuiMainScreen,
} from "@earendil-works/pi-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExplorationTranscriptContainer } from "../../src/modes/interactive/components/exploration-transcript-container.ts";
import { ProgressiveTranscriptContainer } from "../../src/modes/interactive/components/progressive-transcript-container.ts";
import { ToolExecutionComponent } from "../../src/modes/interactive/components/tool-execution.ts";
import { DormantTranscriptRun } from "../../src/modes/interactive/components/transcript-run.ts";
import type { InteractiveMode } from "../../src/modes/interactive/interactive-mode.ts";
import { explorationSurface, invoke } from "./exploration-surface-harness.ts";

const WIDTH = 120 as const;
const TURNS = 60 as const;
const HISTORY_LINES = 40 as const;
const LIVE_TURNS = 24 as const;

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

type TurnTool = "bash" | "read";

/**
 * One turn's messages: a question, a step that calls a tool, its result, and the answer. A live run goes dormant only
 * when its replay paints the same lines. A bash card paints a duration row, so a live bash turn carries `durationMs`
 * in its result the way the shell tool does: the replayed card then paints the same row.
 */
function turnMessages(turn: number, toolName: TurnTool = "bash", durationMs?: number) {
	const prompt: UserMessage = {
		role: "user",
		content: [{ type: "text", text: `question ${turn}` }],
		timestamp: turn,
	};
	const call: ToolCall = {
		type: "toolCall",
		id: `call-${turn}`,
		name: toolName,
		arguments: toolName === "bash" ? { command: `echo ${turn}` } : { path: `file-${turn}.txt` },
	};
	const step: AssistantMessage = {
		...fauxAssistantMessage(""),
		content: [{ type: "text", text: `running step ${turn}` }, call],
		stopReason: "toolUse",
	};
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: call.id,
		toolName,
		content: [{ type: "text", text: `output ${turn}` }],
		...(durationMs === undefined ? {} : { details: { durationMs } }),
		isError: false,
		timestamp: turn,
	};
	const answer: AssistantMessage = { ...fauxAssistantMessage(`answer ${turn}`), stopReason: "stop" };
	return { prompt, call, step, result, answer };
}

function appendTurns(surface: Surface): void {
	const sessionManager = surface.harness.sessionManager;
	for (let turn = 0; turn < TURNS; turn++) {
		const { prompt, step, result, answer } = turnMessages(turn);
		for (const message of [prompt, step, result, answer]) sessionManager.appendMessage(message);
	}
}

/**
 * Runs one turn live, the way the interactive mode sees it: the prompt echoed above the run, then the run's events,
 * each entry appended to the session as the run produces it. `paint` draws a frame while the run is still writing.
 */
async function liveTurn(
	surface: Surface,
	turn: number,
	paint: () => void | Promise<void>,
	toolName: TurnTool = "read",
): Promise<void> {
	const sessionManager = surface.harness.sessionManager;
	const { prompt, call, step, result, answer } = turnMessages(
		turn,
		toolName,
		toolName === "bash" ? 1_000 * (turn + 1) : undefined,
	);
	invoke(surface.mode, "addMessageToChat", prompt);
	await surface.event({ type: "agent_start" });
	sessionManager.appendMessage(prompt);
	await surface.event({ type: "message_start", message: step });
	await surface.event({
		type: "message_update",
		message: step,
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: call, partial: step },
	});
	await surface.event({ type: "message_end", message: step });
	sessionManager.appendMessage(step);
	await surface.event({
		type: "tool_execution_start",
		toolCallId: call.id,
		toolName: call.name,
		args: call.arguments,
	});
	await surface.event({
		type: "tool_execution_end",
		toolCallId: call.id,
		toolName: call.name,
		result: { content: result.content, details: result.details },
		isError: false,
	});
	sessionManager.appendMessage(result);
	await paint();
	await surface.event({ type: "message_start", message: answer });
	await surface.event({ type: "message_end", message: answer });
	sessionManager.appendMessage(answer);
	await surface.event({ type: "agent_end", messages: [], willRetry: false });
}

/**
 * `agent_end` checks a live run against its replay without returning the promise. The returned function resolves once
 * every check started so far has finished.
 */
function liveRunChecks(mode: InteractiveMode): () => Promise<void> {
	const check: unknown = Reflect.get(mode, "verifyLiveRun");
	if (typeof check !== "function") throw new TypeError("Missing interactive method: verifyLiveRun");
	const started: Promise<void>[] = [];
	Reflect.set(mode, "verifyLiveRun", (...args: unknown[]) => {
		const running: Promise<void> = Reflect.apply(check, mode, args);
		started.push(running);
		return running;
	});
	return async () => {
		await Promise.all(started.splice(0));
	};
}

function toolCards(chat: Container): ToolExecutionComponent[] {
	return chat.children.filter((child): child is ToolExecutionComponent => child instanceof ToolExecutionComponent);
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

describe("a segment the main-screen window's top cut in two", () => {
	it("goes dormant once the top has passed the rest of it", async () => {
		// Given: a long session resumed on two main screens, with and without dormant history. The top of the window cuts
		// one resumed turn, so that turn is offered in two parts.
		const lazy = await explorationSurface();
		const eager = await explorationSurface();
		try {
			appendTurns(lazy);
			appendTurns(eager);
			Reflect.apply(Reflect.get(eager.chat, "setMaterializer"), eager.chat, [undefined]);
			await invoke(lazy.mode, "renderInitialMessages");
			await invoke(eager.mode, "renderInitialMessages");
			const screens = [
				{ surface: lazy, frame: await paintMainScreen(lazy.chat) },
				{ surface: eager, frame: await paintMainScreen(eager.chat) },
			] as const;
			const mountedAfterResume = toolCards(lazy.chat).length;

			// When: later messages push the top forward a few lines at a time, past every resumed turn
			for (let later = 0; later < HISTORY_LINES; later++) {
				const message: UserMessage = {
					role: "user",
					content: [{ type: "text", text: `later ${later}` }],
					timestamp: TURNS + later,
				};
				for (const { surface, frame } of screens) {
					invoke(surface.mode, "addMessageToChat", message);
					frame.tui.renderNow();
				}
			}
			for (const { frame } of screens) frame.tui.stop();

			// Then: no resumed turn is left mounted, the turns the top cut included, and the terminal received the same bytes
			expect(mountedAfterResume).toBeGreaterThan(0);
			expect(toolCards(lazy.chat)).toHaveLength(0);
			expect(toolCards(eager.chat)).toHaveLength(TURNS);
			expect(screens[0].frame.terminal.output).toBe(screens[1].frame.terminal.output);
		} finally {
			lazy.cleanup();
			eager.cleanup();
		}
	});
});

describe("a run the transcript showed live", () => {
	/**
	 * Two main screens that ran the same turns live, each turn painted while it ran and again once it had settled: one
	 * with dormant history and one with every child kept built. `rebuiltDuring` is a turn that rebuilds the whole
	 * transcript from the session while its run is still writing. Returns the bytes each terminal received.
	 */
	async function liveMainScreens(
		lazy: Surface,
		eager: Surface,
		{ rebuiltDuring, toolName = "read" }: { readonly rebuiltDuring?: number; readonly toolName?: TurnTool } = {},
	): Promise<{ lazyOutput: string; eagerOutput: string }> {
		Reflect.apply(Reflect.get(eager.chat, "setMaterializer"), eager.chat, [undefined]);
		const screens = [
			{ surface: lazy, frame: await paintMainScreen(lazy.chat), checked: liveRunChecks(lazy.mode) },
			{ surface: eager, frame: await paintMainScreen(eager.chat), checked: liveRunChecks(eager.mode) },
		] as const;
		for (let turn = 0; turn < LIVE_TURNS; turn++) {
			for (const { surface, frame, checked } of screens) {
				const paint = async (): Promise<void> => {
					if (turn === rebuiltDuring) {
						await invoke(surface.mode, "renderInitialMessages", { clearChat: true });
						frame.tui.renderNow();
						await ticks(200);
					}
					frame.tui.renderNow();
				};
				await liveTurn(surface, turn, paint, toolName);
				await checked();
				frame.tui.renderNow();
			}
		}
		for (const { frame } of screens) frame.tui.stop();
		return { lazyOutput: screens[0].frame.terminal.output, eagerOutput: screens[1].frame.terminal.output };
	}

	it.each(["read", "bash"] as const)(
		"goes dormant above the main-screen window like resumed history, paints the same bytes, and rebuilds identical lines (%s turns)",
		async (toolName) => {
			// Given: the same turns run live on two main screens, with and without dormant history
			const lazy = await explorationSurface();
			const eager = await explorationSurface();
			try {
				// When: every turn has been painted; each run's earlier history goes dormant while the run is still writing
				const { lazyOutput, eagerOutput } = await liveMainScreens(lazy, eager, { toolName });

				// Then: the runs above the kept window are dormant and took their tool cards with them, and the terminal
				// received exactly the same bytes. A run whose start went stale when history above it went dormant would not
				// match its replay, so only the first few runs could be dormant.
				const dormant = dormantRuns(lazy.chat).length;
				expect(dormant).toBeGreaterThan(LIVE_TURNS / 2);
				expect(toolCards(lazy.chat)).toHaveLength(LIVE_TURNS - dormant);
				expect(toolCards(eager.chat)).toHaveLength(LIVE_TURNS);
				expect(lazyOutput).toBe(eagerOutput);

				// When: the whole document is needed again
				const rebuilt = await wholeDocument(lazy.chat);

				// Then: every dormant run was rebuilt from the session entries into exactly the lines the built history shows
				expect(rebuilt).toBe(await wholeDocument(eager.chat));
			} finally {
				lazy.cleanup();
				eager.cleanup();
			}
		},
	);

	it("keeps painting what the built history paints when the transcript is rebuilt while a run is still writing", async () => {
		// Given: the same turns run live on two main screens, with and without dormant history
		const lazy = await explorationSurface();
		const eager = await explorationSurface();
		try {
			// When: the transcript is rebuilt in the middle of one run, and the turns go on after it
			const { lazyOutput, eagerOutput } = await liveMainScreens(lazy, eager, { rebuiltDuring: LIVE_TURNS / 2 });

			// Then: history still goes dormant, the terminal received the same bytes, and nothing is lost or doubled
			expect(dormantRuns(lazy.chat).length).toBeGreaterThan(0);
			expect(lazyOutput).toBe(eagerOutput);
			expect(await wholeDocument(lazy.chat)).toBe(await wholeDocument(eager.chat));
		} finally {
			lazy.cleanup();
			eager.cleanup();
		}
	});

	it("comes back for fullscreen and for expanded tool output", async () => {
		// Given: live turns whose history went dormant on the main screen, and the same turns kept built
		const lazy = await explorationSurface();
		const eager = await explorationSurface();
		try {
			await liveMainScreens(lazy, eager);
			const dormantOnMainScreen = dormantRuns(lazy.chat).length;

			// When: fullscreen is chosen and both scroll to the top
			await new Promise<void>((resolve) => {
				invoke(lazy.mode, "switchWhenTranscriptReady", "fullscreen", resolve);
			});
			const lazyFullscreen = showFullscreen(lazy);
			const lazyScreens = await switchAndScrollToTop(lazyFullscreen.tui);
			const eagerFullscreen = showFullscreen(eager);
			const eagerScreens = await switchAndScrollToTop(eagerFullscreen.tui);
			lazyFullscreen.tui.stop();
			eagerFullscreen.tui.stop();
			lazyFullscreen.document.detachAll();
			eagerFullscreen.document.detachAll();

			// Then: nothing is dormant any more and every frame, down to the first question, shows what the built history
			// shows, byte for byte
			expect(dormantOnMainScreen).toBeGreaterThan(0);
			expect(dormantRuns(lazy.chat)).toHaveLength(0);
			expect(lazyScreens).toStrictEqual(eagerScreens);
			expect(lazyFullscreen.terminal.output).toBe(eagerFullscreen.terminal.output);
			expect(lazyScreens.at(-1)?.join("\n")).toContain("question 0");

			// When: tool output is expanded
			invoke(lazy.mode, "setToolsExpanded", true);
			invoke(eager.mode, "setToolsExpanded", true);
			const expanded = await wholeDocument(lazy.chat);

			// Then: the cards that were dropped show their results again, the first one included
			expect(expanded).toContain("output 0");
			expect(expanded).toBe(await wholeDocument(eager.chat));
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

describe("pictures in the fullscreen transcript", () => {
	const PAYLOAD = "A".repeat(40_000);
	const ROWS = 12;

	/** A finished card showing one Kitty picture under a caption. */
	class PictureMessage implements Component {
		private revision = nextRenderRevision();
		private readonly id: number;
		constructor(id: number) {
			this.id = id;
		}
		render(): string[] {
			const options = { maxWidthCells: 20, imageId: this.id, moveCursor: false };
			const picture = renderImage(PAYLOAD, { widthPx: 180, heightPx: 216 }, options);
			expect.assert(picture?.rows === ROWS);
			return [`picture ${this.id}`, picture.sequence, ...Array.from({ length: ROWS - 1 }, () => "")];
		}
		invalidate(): void {
			this.revision = nextRenderRevision();
		}
		getRenderRevision(): number {
			return this.revision;
		}
	}

	function showPictures(withViewport: boolean) {
		const transcript = new ProgressiveTranscriptContainer({
			tailBudget: 1000,
			warmChunkSize: 1000,
			requestRender: () => {},
			...(withViewport
				? {
						viewport: () => ({
							scrollTop: view.scrollTop,
							height: view.viewportHeight,
							followingEnd: view.isFollowingEnd,
						}),
					}
				: {}),
		});
		for (let id = 1; id <= 60; id++) transcript.addChild(new PictureMessage(id));
		const view = new ScrollView(transcript, { follow: "end", primary: true });
		const terminal = new RecordingTerminal();
		terminal.rows = 20;
		const tui = new TuiAltScreen(terminal, false);
		tui.setLayoutRoot(view);
		tui.start();
		const content = vi.spyOn(view, "updateContent");
		return { tui, view, transcript, paintedRows: (): readonly string[] => content.mock.lastCall?.[1] ?? [] };
	}

	it("paints every row as before while far pictures keep no payload", () => {
		const previous = getCapabilities();
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
		const windowed = showPictures(true);
		const reference = showPictures(false);
		try {
			const compare = (step: string): void => {
				windowed.tui.renderNow();
				reference.tui.renderNow();
				expect(windowed.tui.getScreenLines(), step).toStrictEqual(reference.tui.getScreenLines());
			};
			compare("end");
			compare("end, released");
			const rows = windowed.paintedRows();
			expect(rows).toHaveLength(60 * (ROWS + 1));
			// 60 pictures of 13 rows under a 20-row screen: the screen and one screen on each side hold five at most.
			expect(rows.filter(isImageLine).length).toBeLessThanOrEqual(5);

			for (let step = 0; step < 90; step++) {
				windowed.view.scrollBy(step % 7 === 6 ? 45 : -17);
				reference.view.scrollBy(step % 7 === 6 ? 45 : -17);
				compare(`scroll ${step}`);
			}

			// Leaving fullscreen paints the whole kept window: every picture is rendered again, exactly as it was.
			expect(windowed.transcript.render(WIDTH)).toStrictEqual(reference.transcript.render(WIDTH));
		} finally {
			windowed.tui.stop();
			reference.tui.stop();
			setCapabilities(previous);
		}
	});
});

describe("children near the viewport in fullscreen", () => {
	/** Fourteen rows; counts how often it was told that it is near the viewport. */
	class WaitingMessage implements Component {
		near = 0;
		private readonly revision = nextRenderRevision();
		render(): string[] {
			return Array.from({ length: 14 }, (_, row) => `row ${row}`);
		}
		invalidate(): void {}
		getRenderRevision(): number {
			return this.revision;
		}
		nearViewport(): void {
			this.near++;
		}
	}

	it("are told so, and no child that was only rendered to be measured", () => {
		// Given: sixty children under a 20-row screen that follows the end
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
		const children = Array.from({ length: 60 }, () => new WaitingMessage());
		for (const child of children) transcript.addChild(child);
		const view = new ScrollView(transcript, { follow: "end", primary: true });
		const terminal = new RecordingTerminal();
		terminal.rows = 20;
		const tui = new TuiAltScreen(terminal, false);
		tui.setLayoutRoot(view);
		tui.start();
		try {
			// When: the end is painted
			tui.renderNow();
			tui.renderNow();
			const told = children.map((child) => child.near > 0);

			// Then: only the last few, the screen and one screen above it, were told
			const first = told.indexOf(true);
			expect(first).toBeGreaterThanOrEqual(54);
			expect(told.slice(first).every(Boolean)).toBe(true);

			// When: the reader goes to the start
			view.scrollToStart();
			tui.renderNow();
			tui.renderNow();

			// Then: the first children are told, and the middle never was
			expect(children[0]?.near).toBeGreaterThan(0);
			expect(children[30]?.near).toBe(0);
		} finally {
			tui.stop();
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
