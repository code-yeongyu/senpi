import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import { Box, type Component, Container, getCapabilities, MouseRegion, Text } from "@earendil-works/pi-tui";
import type { ToolRenderContext } from "../../../core/extensions/types.ts";
import { createAllToolDefinitions, type ToolName } from "../../../core/tools/index.ts";
import { theme } from "../theme/theme.ts";
import { formatToolProgressLine, readToolProgress } from "../tool-progress.ts";
import {
	createToolCallFallback,
	createToolResultFallback,
	formatToolExecutionFallback,
} from "./tool-execution-fallback.ts";
import type {
	ToolExecutionIdentity,
	ToolExecutionRenderState,
	ToolExecutionResult,
	ToolRenderers,
} from "./tool-execution-types.ts";
import { isComponent, ToolRendererBoundary } from "./tool-renderer-boundary.ts";

/**
 * The built-in renderers, one set per working directory. Each card used to build all nine tool
 * definitions and keep its own copy of one, descriptions included, for the rest of the session (#2537).
 * Deliberately unbounded: a session renders cards for a handful of working directories at most.
 */
const builtInDefinitionsByCwd = new Map<string, Record<ToolName, ToolRenderers>>();

function builtInDefinitionsFor(cwd: string): Record<ToolName, ToolRenderers> {
	let definitions = builtInDefinitionsByCwd.get(cwd);
	if (definitions === undefined) {
		definitions = createAllToolDefinitions(cwd);
		builtInDefinitionsByCwd.set(cwd, definitions);
	}
	return definitions;
}
type RendererSlot = "call" | "result";

/** The component a renderer returned for a slot, with the boundary and click region that show it. */
type RenderedSlot = {
	readonly component: Component;
	readonly boundary: ToolRendererBoundary;
	readonly child: Component;
};

/** What a released renderer keeps instead of its last render state; `update` sets the real one before any paint. */
const RELEASED_STATE: ToolExecutionRenderState = {
	args: undefined,
	executionStarted: false,
	argsComplete: false,
	isPartial: false,
	expanded: false,
	showImages: false,
	spinnerFrame: 0,
	result: undefined,
};

export class ToolExecutionRenderer extends Container {
	private readonly identity: ToolExecutionIdentity;
	private readonly builtInDefinition: ToolRenderers | undefined;
	private readonly contentBox: Box;
	private readonly contentText: Text;
	private readonly selfRenderContainer = new Container();
	private readonly rendererState: Record<string, unknown> = {};
	private readonly disposedRendererComponents = new WeakSet<Component>();
	private readonly onInvalidate: () => void;
	private readonly onToggleExpanded: (() => void) | undefined;
	private state: ToolExecutionRenderState;
	private suspended = false;
	/** Whether the last `update` read the spinner frame: a progress line, or a renderer that read `spinnerFrame`. */
	#readSpinnerFrame = true;
	private callSlot?: RenderedSlot;
	private resultSlot?: RenderedSlot;

	constructor(
		identity: ToolExecutionIdentity,
		state: ToolExecutionRenderState,
		onInvalidate: () => void,
		onToggleExpanded?: () => void,
	) {
		super();
		this.identity = identity;
		this.state = state;
		this.onInvalidate = onInvalidate;
		this.onToggleExpanded = onToggleExpanded;
		this.builtInDefinition = builtInDefinitionsFor(identity.cwd)[identity.toolName as ToolName];
		this.contentBox = new Box(1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.contentText = new Text("", 1, 1, (text: string) => theme.bg("toolPendingBg", text));
		this.addChild(
			this.hasRendererDefinition
				? this.renderShell === "self"
					? this.selfRenderContainer
					: this.contentBox
				: this.clickToExpand(this.contentText),
		);
	}

	/** Left-clicking a finished tool card toggles it (upstream 71026970a); pending cards ignore clicks. */
	private clickToExpand(component: Component): Component {
		const onToggleExpanded = this.onToggleExpanded;
		if (!onToggleExpanded) return component;
		return new MouseRegion(component, (event) => {
			if (!this.state.result || event.type !== "click" || event.button !== "left") return undefined;
			onToggleExpanded();
			return { handled: true };
		});
	}

	get hasRendererDefinition(): boolean {
		return this.builtInDefinition !== undefined || this.identity.toolDefinition !== undefined;
	}

	get hasResultRenderer(): boolean {
		return this.getResultRenderer() !== undefined;
	}

	get readSpinnerFrame(): boolean {
		return this.#readSpinnerFrame;
	}

	get renderShell(): "default" | "self" {
		const customShell = this.identity.toolDefinition?.renderShell;
		return customShell ?? this.builtInDefinition?.renderShell ?? "default";
	}

	update(state: ToolExecutionRenderState): void {
		this.suspended = false;
		this.state = state;
		const background = state.isPartial
			? (text: string) => theme.bg("toolPendingBg", text)
			: state.result?.isError
				? (text: string) => theme.bg("toolErrorBg", text)
				: (text: string) => theme.bg("toolSuccessBg", text);

		const progress = state.isPartial ? readToolProgress(state.result?.details) : undefined;
		this.#readSpinnerFrame = progress !== undefined;
		if (!this.hasRendererDefinition) {
			this.contentText.setCustomBgFn(background);
			let text = formatToolExecutionFallback(this.identity.toolName, state.args, state.result, state.showImages);
			if (progress) text += `\n${formatToolProgressLine(progress, Date.now(), state.spinnerFrame)}`;
			this.contentText.setText(text);
			return;
		}

		const container = this.renderShell === "self" ? this.selfRenderContainer : this.contentBox;
		if (container instanceof Box) container.setBgFn(background);
		const children: Component[] = [];
		this.renderCall(children);
		if (state.result) this.renderResult(children, state.result);
		if (progress) children.push(new Text(formatToolProgressLine(progress, Date.now(), state.spinnerFrame), 0, 0));
		// The same children keep the container's render cache, so the rebuild repaints only the rows that changed.
		const current = container.children;
		if (children.length === current.length && children.every((child, index) => child === current[index])) return;
		container.detachAll();
		for (const child of children) container.addChild(child);
	}

	/** Drops the built call and result content; the next `update` builds it again from state. */
	releaseContent(): void {
		this.contentBox.detachAll();
		this.selfRenderContainer.detachAll();
		this.contentText.setText("");
		this.callSlot = undefined;
		this.resultSlot = undefined;
		// The last render state held its own filtered copy of the result (about 2 KB per card); the card keeps the
		// original and passes a fresh state to `update` when it is painted again (#2537).
		this.state = RELEASED_STATE;
	}

	/**
	 * `releaseContent` plus the resources the renderers own, for a view that is hidden or going away: render state
	 * (timers) and components are disposed. The next `update` builds everything again.
	 */
	suspend(): void {
		if (this.suspended) return;
		this.suspended = true;
		const components = new Set([this.callSlot?.component, this.resultSlot?.component]);
		this.releaseContent();
		this.disposeRenderState(this.identity.toolDefinition);
		if (this.builtInDefinition !== this.identity.toolDefinition) this.disposeRenderState(this.builtInDefinition);
		for (const component of components) this.disposeRendererComponent(component);
	}

	override dispose(): void {
		this.suspend();
		super.dispose();
	}

	private getCallRenderer(): ToolRenderers["renderCall"] {
		return this.identity.toolDefinition?.renderCall ?? this.builtInDefinition?.renderCall;
	}

	private getResultRenderer(): ToolRenderers["renderResult"] {
		return this.identity.toolDefinition?.renderResult ?? this.builtInDefinition?.renderResult;
	}

	private getRenderContext(lastComponent: Component | undefined): ToolRenderContext<Record<string, unknown>, unknown> {
		const state = this.state;
		const readSpinnerFrame = () => {
			this.#readSpinnerFrame = true;
			return state.spinnerFrame;
		};
		return {
			args: this.state.args,
			toolCallId: this.identity.toolCallId,
			invalidate: this.onInvalidate,
			lastComponent,
			state: this.rendererState,
			cwd: this.identity.cwd,
			executionStarted: this.state.executionStarted,
			argsComplete: this.state.argsComplete,
			isPartial: this.state.isPartial,
			expanded: this.state.expanded,
			showImages: this.state.showImages,
			imageProtocol: getCapabilities().images,
			isError: this.state.result?.isError ?? false,
			hasResult: this.state.result !== undefined,
			get spinnerFrame() {
				return readSpinnerFrame();
			},
		};
	}

	/** The fallbacks are built only where they show: they serialize the whole arguments or result. */
	private renderCall(children: Component[]): void {
		const { args, expanded } = this.state;
		const createFallback = () => createToolCallFallback(this.identity.toolName, args, expanded);
		const renderer = this.getCallRenderer();
		if (!renderer) {
			children.push(this.clickToExpand(createFallback()));
			return;
		}
		try {
			const component = renderer(args, theme, this.getRenderContext(this.callSlot?.component));
			this.addRendererComponent(children, "call", component, createFallback);
		} catch {
			this.setSlot("call", undefined);
			children.push(this.clickToExpand(createFallback()));
		}
	}

	private renderResult(children: Component[], result: ToolExecutionResult): void {
		const { showImages } = this.state;
		const createFallback = () => createToolResultFallback(result, showImages);
		const renderer = this.getResultRenderer();
		if (!renderer) {
			this.addFallback(children, createFallback());
			return;
		}
		try {
			const agentResult = { content: result.content, details: result.details } satisfies AgentToolResult<unknown>;
			const component = renderer(
				agentResult,
				{ expanded: this.state.expanded, isPartial: this.state.isPartial },
				theme,
				this.getRenderContext(this.resultSlot?.component),
			);
			this.addRendererComponent(children, "result", component, createFallback);
		} catch {
			this.setSlot("result", undefined);
			this.addFallback(children, createFallback());
		}
	}

	private addRendererComponent(
		children: Component[],
		slot: RendererSlot,
		value: unknown,
		createFallback: () => Component | undefined,
	): void {
		if (!isComponent(value)) {
			this.setSlot(slot, undefined);
			this.addFallback(children, createFallback());
			return;
		}
		// A renderer that returns its `lastComponent` keeps the boundary and click region that show it.
		const current = this.getSlot(slot);
		if (current?.component === value) {
			current.boundary.setFallback(createFallback);
			children.push(current.child);
			return;
		}
		const boundary = new ToolRendererBoundary(
			value,
			createFallback,
			() => {
				if (this.callSlot?.component === value) this.callSlot = undefined;
				if (this.resultSlot?.component === value) this.resultSlot = undefined;
			},
			() => this.disposeRendererComponent(value),
		);
		const child = this.clickToExpand(boundary);
		this.setSlot(slot, { component: value, boundary, child });
		children.push(child);
	}

	private addFallback(children: Component[], fallback: Component | undefined): void {
		if (fallback) children.push(this.clickToExpand(fallback));
	}

	private getSlot(slot: RendererSlot): RenderedSlot | undefined {
		return slot === "call" ? this.callSlot : this.resultSlot;
	}

	private setSlot(slot: RendererSlot, rendered: RenderedSlot | undefined): void {
		const previous = this.getSlot(slot)?.component;
		if (slot === "call") this.callSlot = rendered;
		else this.resultSlot = rendered;
		if (previous !== this.callSlot?.component && previous !== this.resultSlot?.component) {
			this.disposeRendererComponent(previous);
		}
	}

	private disposeRenderState(definition: ToolRenderers | undefined): void {
		try {
			definition?.disposeRenderState?.(this.rendererState);
		} catch {
			// Extension cleanup is a boundary: a throwing hook must not stop the remaining cleanup.
		}
	}

	/** Both slots may share one component, and a failed boundary disposes early: dispose each only once. */
	private disposeRendererComponent(component: Component | undefined): void {
		if (!component || this.disposedRendererComponents.has(component)) return;
		this.disposedRendererComponents.add(component);
		try {
			const dispose: unknown = Reflect.get(component, "dispose");
			if (typeof dispose === "function") Reflect.apply(dispose, component, []);
		} catch {
			// Same boundary as above: `dispose` may be a throwing accessor or method.
		}
	}
}
