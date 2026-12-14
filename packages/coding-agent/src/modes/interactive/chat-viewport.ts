import { HStack, type Component, Container, ScrollView, type ScrollViewScrollbar, Spacer, VStack } from "@earendil-works/pi-tui";

export class ComposerContainer extends Container {
	private isVisible = true;

	get visible(): boolean {
		return this.isVisible;
	}

	set visible(visible: boolean) {
		if (visible === this.isVisible) return;
		this.isVisible = visible;
		this.invalidate();
	}

	override render(width: number): string[] {
		return this.isVisible ? super.render(width) : [];
	}
}

export interface ChatViewportOptions {
	readonly document: Component;
	/** Paint the transcript across the same inset rail as the composer. */
	readonly transcriptInset?: number;
	readonly pendingMessages: Component;
	readonly status: Component;
	/** Tool-hook status rows shown between the session status and the widgets above the editor. */
	readonly hookStatus?: Component;
	/** Startup tip rows, under the hook status so a transient hook line never pushes them. */
	readonly tip?: Component;
	readonly editor: Component;
	readonly editorVisible?: () => boolean;
	readonly footer: Component;
	readonly widgetsAbove?: Component;
	readonly widgetsBelow?: Component;
	readonly scrollbar?: ScrollViewScrollbar;
	readonly scrollbarTrackStyle?: (text: string) => string;
	readonly scrollbarThumbStyle?: (text: string) => string;
}

export interface ChatViewport {
	readonly root: Component;
	readonly transcript: ScrollView;
}

/** Shared fullscreen transcript and fixed input-dock layout. */
export function createChatViewport(options: ChatViewportOptions): ChatViewport {
	const transcript = new ScrollView(
		options.transcriptInset === undefined
			? options.document
			: new HStack([
					{ component: new Spacer(0), basis: options.transcriptInset, shrink: 0 },
					{ component: options.document, basis: 0, grow: 1, shrink: 1, minSize: 1 },
					{ component: new Spacer(0), basis: options.transcriptInset, shrink: 0 },
				]),
			{
				follow: "end",
				primary: true,
				overscroll: "chain",
				scrollbar: options.scrollbar ?? "auto",
				...(options.scrollbarTrackStyle === undefined ? {} : { scrollbarTrackStyle: options.scrollbarTrackStyle }),
				...(options.scrollbarThumbStyle === undefined ? {} : { scrollbarThumbStyle: options.scrollbarThumbStyle }),
		},
	);
	const dock = new VStack([
		{ component: options.pendingMessages, shrink: 1, minSize: 0 },
		// Hook rows sit above the status/tip block: a hook line appearing must not push the tip.
		...(options.hookStatus === undefined ? [] : [{ component: options.hookStatus, shrink: 1, minSize: 0 }]),
		{ component: options.status, shrink: 1, minSize: 0 },
		// The startup tip is the row closest to the composer, so a growing dock never scrolls it away.
		...(options.tip === undefined ? [] : [{ component: options.tip, shrink: 1, minSize: 0 }]),
		...(options.widgetsAbove === undefined ? [] : [{ component: options.widgetsAbove, shrink: 1, minSize: 0 }]),
		{
			component: options.editor,
			shrink: 1,
			minSize: options.editorVisible?.() === false ? 0 : 3,
			visible: () => options.editorVisible?.() ?? true,
		},
		...(options.widgetsBelow === undefined ? [] : [{ component: options.widgetsBelow, shrink: 1, minSize: 0 }]),
		{ component: options.footer, shrink: 1, minSize: 0 },
	]);
	// A dock taller than the screen (a long ask-user question, senpi#4331) scrolls instead of clipping its rows; it
	// follows its end so the editor stays in view, and a wheel it cannot use chains on to the transcript. No scrollbar:
	// an overlay bar would cover the last column and cut a wide glyph there, and a reserved one would narrow the editor.
	const dockScroll = new ScrollView(dock, { follow: "end", overscroll: "chain", scrollbar: "hidden" });
	return {
		transcript,
		root: new VStack([
			{ component: transcript, basis: 0, grow: 1, shrink: 1, minSize: 1 },
			{ component: dockScroll, basis: "auto", grow: 0, shrink: 1, minSize: 1 },
		]),
	};
}
