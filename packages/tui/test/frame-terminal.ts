import { VirtualTerminal } from "./virtual-terminal.ts";

/** Subscribe to the real synchronized-output completion before triggering a frame. */
export class FrameTerminal extends VirtualTerminal {
	private onFrame?: () => void;

	override write(data: string): void {
		super.write(data);
		if (data.includes("\x1b[?2026l")) this.onFrame?.();
	}

	/**
	 * Also complete a frame when `renderer` finishes a render that wrote nothing. A frame that changes nothing on screen
	 * sends no synchronized update, so only the finished render can signal it.
	 */
	observeRenderer(renderer: object): void {
		const render: unknown = Reflect.get(renderer, "doRender");
		if (typeof render !== "function") throw new Error("renderer has no doRender method");
		Reflect.set(renderer, "doRender", (...args: unknown[]): unknown => {
			const result: unknown = Reflect.apply(render, renderer, args);
			this.onFrame?.();
			return result;
		});
	}

	async frame(action: () => void): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			const deadline = setTimeout(() => {
				this.onFrame = undefined;
				reject(new Error("No completed TUI frame"));
			}, 2000);
			this.onFrame = () => {
				clearTimeout(deadline);
				this.onFrame = undefined;
				void this.flush().then(resolve, reject);
			};
			action();
		});
	}
}
