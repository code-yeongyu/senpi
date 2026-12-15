import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
	type Component,
	Container,
	Markdown,
	type MarkdownTheme,
	nextRenderRevision,
	Spacer,
	Text,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import type { MarkdownTransformer } from "../../../core/extensions/types.ts";
import { sharedMarkdownTheme, theme } from "../theme/theme.ts";
import { type AssistantRenderDescriptor, createAssistantRenderDescriptors } from "./assistant-render-descriptors.ts";
import { createMarkdownTransform } from "./markdown-transform.ts";
import { createBoundedRenderSignature } from "./render-signature.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";
const OSC133_ZONE_END = "\x1b]133;B\x07";
const OSC133_ZONE_FINAL = "\x1b]133;C\x07";

function assertNever(value: never): never {
	throw new TypeError(`Unexpected assistant render variant: ${String(value)}`);
}

/** `content` is matched block by block; no render path reads `usage`, which a provider may replace on every delta. */
const UNRENDERED_MESSAGE_FIELDS: ReadonlySet<string> = new Set(["content", "usage"]);
const BLOCK_START = Symbol("assistant render block");
/** The override lists of a component nobody clicked: signatures share it instead of spreading an empty Map. */
const NO_OVERRIDES = Object.freeze([]);

/**
 * Appends the own fields of `source` as key/value pairs, or returns false at the first nested value: an object can
 * change in place while the field still holds the same reference, so only primitive values can prove a later
 * message renders the same.
 */
function appendRenderedFields(values: unknown[], source: object, skipped?: ReadonlySet<string>): boolean {
	const fields = source as Record<string, unknown>;
	for (const key of Object.keys(fields)) {
		if (skipped?.has(key)) continue;
		const value = fields[key];
		if ((typeof value === "object" && value !== null) || typeof value === "function") return false;
		values.push(key, value);
	}
	return true;
}

/** The index after `source`'s fields when they equal the ones recorded from `start`, else -1. */
function matchRenderedFields(
	values: readonly unknown[],
	start: number,
	source: object,
	skipped?: ReadonlySet<string>,
): number {
	const fields = source as Record<string, unknown>;
	let index = start;
	for (const key of Object.keys(fields)) {
		if (skipped?.has(key)) continue;
		if (values[index] !== key || !Object.is(values[index + 1], fields[key])) return -1;
		index += 2;
	}
	return index;
}

/** Every message value a rebuild can read, flattened into `values`; undefined when the message holds a nested value. */
function recordRenderInputs(message: AssistantMessage, values: unknown[] = []): unknown[] | undefined {
	values.length = 0;
	if (!appendRenderedFields(values, message, UNRENDERED_MESSAGE_FIELDS)) return undefined;
	for (const block of message.content) {
		values.push(BLOCK_START);
		if (!appendRenderedFields(values, block)) return undefined;
	}
	return values;
}

function matchesRenderInputs(values: readonly unknown[], message: AssistantMessage): boolean {
	let index = matchRenderedFields(values, 0, message, UNRENDERED_MESSAGE_FIELDS);
	for (const block of message.content) {
		if (index < 0 || values[index] !== BLOCK_START) return false;
		index = matchRenderedFields(values, index + 1, block);
	}
	return index === values.length;
}

/**
 * What `createMessageSignature` reads from a message, rebuilt from the values `recordRenderInputs` recorded: the own
 * fields of the message (but `content` and `usage`) and of each block, under the same keys in the same order. Message
 * data is plain records (the contract the first early return of `updateContent` relies on), so the rebuilt fields sign
 * the same as the recorded message did. Null-prototype records keep every recorded key an own field.
 */
function recordedSignatureFields(values: readonly unknown[]): {
	readonly fields: Readonly<Record<string, unknown>>;
	readonly content: readonly object[];
} {
	const fields: Record<string, unknown> = Object.create(null);
	const content: Record<string, unknown>[] = [];
	let target = fields;
	let index = 0;
	while (index < values.length) {
		const key = values[index];
		if (key === BLOCK_START) {
			target = Object.create(null);
			content.push(target);
			index += 1;
		} else {
			target[String(key)] = values[index + 1];
			index += 2;
		}
	}
	return { fields, content };
}

/** The folded handoff line: always one row, cut to the width instead of wrapping (senpi#3323). */
class SingleLine implements Component {
	private readonly revision = nextRenderRevision();
	private readonly text: string;
	private readonly pad: number;
	constructor(text: string, pad: number) {
		this.text = text;
		this.pad = pad;
	}
	render(width: number): string[] {
		const room = Math.max(1, width - this.pad);
		return [`${" ".repeat(this.pad)}${truncateToWidth(this.text, room)}`];
	}
	invalidate(): void {}
	getRenderRevision(): number {
		return this.revision;
	}
}

export class AssistantMessageComponent extends Container {
	/** Dropped by every rebuild and invalidation, so it holds the lines of the current state at `width`. */
	private renderCache?: { readonly lines: string[]; readonly width: number };
	private contentContainer: Container;
	private hideThinkingBlock: boolean;
	private markdownTheme: MarkdownTheme;
	private hiddenThinkingLabel: string;
	private outputPad: number;
	private markdownTransformers: readonly MarkdownTransformer[];
	private lastMessage?: AssistantMessage;
	/**
	 * Signature (`createMessageSignature`) of the message the last rebuild drew, read only by an update that passes the
	 * same object again. While `signatureDeferred` holds it is not computed yet: it is the signature of the values
	 * `renderInputs` recorded. Undefined otherwise makes that update rebuild.
	 */
	private lastMessageSignature?: string;
	private signatureDeferred = false;
	/** What the last rebuild read from its message (`recordRenderInputs`); undefined when it held a nested value. */
	private renderInputs?: unknown[];
	private renderDescriptors: readonly AssistantRenderDescriptor[] = [];
	private hasToolCalls = false;
	private expanded = false;
	private providerErrorOwned = false;
	private ownsTurnNotice = false;
	private isStreaming = false;
	private thinkingVisibilityOverrides = new Map<number, boolean>();
	private handoffOpenOverrides = new Map<number, boolean>();
	/** Moves whenever the cached render is dropped; output is a function of the state `updateContent` records. */
	private revision = nextRenderRevision();

	constructor(
		message?: AssistantMessage,
		hideThinkingBlock = false,
		markdownTheme: MarkdownTheme = sharedMarkdownTheme(),
		hiddenThinkingLabel = "Thinking...",
		outputPad = 1,
		markdownTransformers: readonly MarkdownTransformer[] = [],
	) {
		super();

		this.hideThinkingBlock = hideThinkingBlock;
		this.markdownTheme = markdownTheme;
		this.hiddenThinkingLabel = hiddenThinkingLabel;
		this.outputPad = outputPad;
		this.markdownTransformers = markdownTransformers;

		// Container for text/thinking content
		this.contentContainer = new Container();
		this.addChild(this.contentContainer);

		if (message) this.updateContent(message);
	}

	override invalidate(): void {
		this.renderCache = undefined;
		this.revision = nextRenderRevision();
		super.invalidate();
		this.renderDescriptors = [];
		this.refreshContent();
	}

	setHideThinkingBlock(hide: boolean): void {
		if (this.hideThinkingBlock === hide) return;
		this.hideThinkingBlock = hide;
		this.thinkingVisibilityOverrides.clear();
		this.refreshContent();
	}

	setHiddenThinkingLabel(label: string): void {
		if (this.hiddenThinkingLabel === label) return;
		this.hiddenThinkingLabel = label;
		this.refreshContent();
	}

	setExpanded(expanded: boolean): void {
		if (this.expanded === expanded) return;
		this.expanded = expanded;
		this.handoffOpenOverrides.clear();
		this.refreshContent();
	}

	/** A replayed turn draws in one component, so it shows its own turn-ending notice (senpi#4958). */
	setOwnsTurnNotice(owned: boolean): void {
		if (this.ownsTurnNotice === owned) return;
		this.ownsTurnNotice = owned;
		this.refreshContent();
	}

	setProviderErrorOwned(owned: boolean): void {
		if (this.providerErrorOwned === owned) return;
		this.providerErrorOwned = owned;
		this.refreshContent();
	}

	/** A thinking run or handoff block was toggled by a click: a rebuild from the message would not show that. */
	get hasLocalToggles(): boolean {
		return this.thinkingVisibilityOverrides.size > 0 || this.handoffOpenOverrides.size > 0;
	}

	/** Transcript-only reasoning/empty streaming heads may sit inside a compact exploration group. */
	get isExplorationDetail(): boolean {
		return this.renderDescriptors.every((part) => part.kind === "spacer" || part.kind === "thinking-label");
	}

	setOutputPad(padding: number): void {
		this.outputPad = padding;
		this.renderDescriptors = [];
		this.refreshContent();
	}

	override getRenderRevision(): number {
		return this.revision;
	}

	/**
	 * Returns the cached array itself: every parent reads a child's lines, copies them into its own array, or hands
	 * them on unchanged to one that does; none writes into them.
	 */
	override render(width: number): string[] {
		if (this.renderCache?.width === width) return this.renderCache.lines;

		const lines = super.render(width);
		if (!this.hasToolCalls && lines.length > 0) {
			lines[0] = OSC133_ZONE_START + lines[0];
			lines[lines.length - 1] = OSC133_ZONE_END + OSC133_ZONE_FINAL + lines[lines.length - 1];
		}
		this.renderCache = { lines, width };
		return lines;
	}

	updateContent(message: AssistantMessage, isStreaming = this.isStreaming): void {
		const previousMessage = this.lastMessage;
		const streamingChanged = this.isStreaming !== isStreaming;
		this.isStreaming = isStreaming;
		this.lastMessage = message;
		// A new object repeating every value the last rebuild read (a streaming delta behind the reveal) would rebuild
		// the same descriptors, children and lines. Component state changes rebuild through refreshContent instead.
		if (
			!streamingChanged &&
			previousMessage !== message &&
			this.renderInputs !== undefined &&
			matchesRenderInputs(this.renderInputs, message)
		) {
			return;
		}
		let messageSignature: string | undefined;
		if (
			!streamingChanged &&
			previousMessage === message &&
			(this.signatureDeferred || this.lastMessageSignature !== undefined)
		) {
			// The same object may have been edited in place since the last rebuild: it rebuilds when its signature moved.
			// Recorded values it still matches sign the same, so only a mismatch computes signatures.
			const recorded = this.renderInputs;
			if (recorded !== undefined && matchesRenderInputs(recorded, message)) return;
			if (this.signatureDeferred && recorded !== undefined) {
				this.lastMessageSignature = this.createRecordedSignature(recorded);
				this.signatureDeferred = false;
			}
			messageSignature = this.createMessageSignature(message);
			if (messageSignature === this.lastMessageSignature) return;
		}
		this.renderInputs = recordRenderInputs(message, this.renderInputs);
		// Only a same-object update reads the signature, so a rebuild that recorded its inputs defers computing it.
		this.signatureDeferred = messageSignature === undefined && this.renderInputs !== undefined;
		this.lastMessageSignature = this.signatureDeferred
			? undefined
			: (messageSignature ?? this.createMessageSignature(message));
		this.renderCache = undefined;
		this.revision = nextRenderRevision();
		if (streamingChanged) this.renderDescriptors = [];
		this.hasToolCalls = message.content.some((content) => content.type === "toolCall");
		const descriptors = createAssistantRenderDescriptors(message, {
			expanded: this.expanded,
			providerErrorOwned: this.providerErrorOwned,
			hiddenThinkingLabel: this.hiddenThinkingLabel,
			hideThinkingBlock: this.hideThinkingBlock,
			thinkingVisibilityOverrides: this.thinkingVisibilityOverrides,
			handoffOpenOverrides: this.handoffOpenOverrides,
			hasToolCalls: this.hasToolCalls,
			ownsTurnNotice: this.ownsTurnNotice,
		});
		this.reconcileRenderDescriptors(descriptors);
	}

	private reconcileRenderDescriptors(descriptors: readonly AssistantRenderDescriptor[]): void {
		let divergentIndex = 0;
		const sharedLength = Math.min(this.renderDescriptors.length, descriptors.length);
		while (divergentIndex < sharedLength) {
			const previous = this.renderDescriptors[divergentIndex];
			const next = descriptors[divergentIndex];
			const child = this.contentContainer.children[divergentIndex];
			if (!previous || !next || !child || previous.kind !== next.kind) break;
			if (previous.text !== next.text) {
				if ((next.kind === "text-md" || next.kind === "thinking-md") && child instanceof Markdown) {
					// A text changed in place is a step of a growing message that the next step replaces, so it stays out
					// of the shared Markdown caches. `isStreaming` cannot tell: the paced reveal leaves it false, and the
					// message end that turns it on rebuilds the children, which then store the settled text.
					child.setText(next.text, true);
				} else break;
			}
			divergentIndex++;
		}
		for (const child of this.contentContainer.children.splice(divergentIndex)) child.dispose?.();
		for (const descriptor of descriptors.slice(divergentIndex))
			this.contentContainer.addChild(this.createRenderChild(descriptor));
		this.renderDescriptors = descriptors;
	}

	private createRenderChild(descriptor: AssistantRenderDescriptor): Component {
		switch (descriptor.kind) {
			case "spacer":
				return new Spacer(1);
			case "text-md":
				return new Markdown(descriptor.text, this.outputPad, 0, this.markdownTheme, undefined, {
					transform: createMarkdownTransform("assistant", this.isStreaming, this.markdownTransformers),
				});
			case "thinking-md":
				return this.withThinkingToggle(
					new Markdown(
						descriptor.text,
						this.outputPad,
						0,
						this.markdownTheme,
						{
							color: (text: string) => theme.fg("thinkingText", text),
							italic: true,
						},
						{
							transform: createMarkdownTransform(
								"assistant-thinking",
								this.isStreaming,
								this.markdownTransformers,
							),
						},
					),
					descriptor,
				);
			case "thinking-label":
				return this.withThinkingToggle(new Text(descriptor.text, this.outputPad, 0), descriptor);
			case "error-text":
			case "status-text":
			case "notice-text":
				return new Text(descriptor.text, this.outputPad, 0);
			case "provider-native-summary":
				return new Text(descriptor.text, 1, 0);
			case "provider-native-body":
				return new Text(descriptor.text, 3, 0);
			case "handoff-line":
				return this.withHandoffToggle(new SingleLine(descriptor.text, this.outputPad), descriptor);
			case "handoff-body":
				return this.withHandoffToggle(new Text(descriptor.text, this.outputPad, 0), descriptor);
			default:
				return assertNever(descriptor.kind);
		}
	}

	/**
	 * Left-clicking a thinking run toggles that run between its label and its body (upstream
	 * 71026970a). The mouse handler is attached to the Markdown/Text child itself so the
	 * incremental reconciler still sees the same child types it updates in place.
	 */
	private withThinkingToggle(component: Component, descriptor: AssistantRenderDescriptor): Component {
		const runIndex = descriptor.thinkingRun;
		if (runIndex === undefined) return component;
		component.handleMouse = (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			const hidden = this.thinkingVisibilityOverrides.get(runIndex) ?? this.hideThinkingBlock;
			this.thinkingVisibilityOverrides.set(runIndex, !hidden);
			this.refreshContent();
			return { handled: true };
		};
		return component;
	}

	/** Left-clicking a handoff fold line or its open body toggles that block, like a thinking run. */
	private withHandoffToggle(component: Component, descriptor: AssistantRenderDescriptor): Component {
		const block = descriptor.handoffBlock;
		if (block === undefined) return component;
		component.handleMouse = (event) => {
			if (event.type !== "click" || event.button !== "left") return undefined;
			const open = this.handoffOpenOverrides.get(block) ?? this.expanded;
			this.handoffOpenOverrides.set(block, !open);
			this.refreshContent();
			return { handled: true };
		};
		return component;
	}

	private createMessageSignature(message: AssistantMessage): string {
		return this.createSignature(message.content, message.diagnostics, message.errorMessage, message.stopReason);
	}

	/**
	 * The signature the message whose inputs `recordRenderInputs` recorded in `values` had. Every change of the state it
	 * signs besides the message rebuilds through `refreshContent`, so the current state is the state of that rebuild.
	 */
	private createRecordedSignature(values: readonly unknown[]): string {
		const { fields, content } = recordedSignatureFields(values);
		return this.createSignature(content, fields.diagnostics, fields.errorMessage, fields.stopReason);
	}

	private createSignature(content: unknown, diagnostics: unknown, errorMessage: unknown, stopReason: unknown): string {
		return createBoundedRenderSignature({
			content,
			hiddenThinkingLabel: this.hiddenThinkingLabel,
			hideThinkingBlock: this.hideThinkingBlock,
			thinkingVisibilityOverrides:
				this.thinkingVisibilityOverrides.size === 0 ? NO_OVERRIDES : [...this.thinkingVisibilityOverrides],
			handoffOpenOverrides: this.handoffOpenOverrides.size === 0 ? NO_OVERRIDES : [...this.handoffOpenOverrides],
			expanded: this.expanded,
			errorState: [diagnostics, errorMessage],
			stopReason,
		});
	}

	private refreshContent(): void {
		if (!this.lastMessage) return;
		this.lastMessageSignature = undefined;
		this.signatureDeferred = false;
		this.updateContent(this.lastMessage);
	}
}
