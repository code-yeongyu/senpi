import { createHash } from "node:crypto";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { Credential } from "@earendil-works/pi-ai";
import { slotsOfOwnKind } from "@earendil-works/pi-ai/auth/pool/kinds";
import { applyAccountOrder, rendezvousOrder } from "@earendil-works/pi-ai/auth/pool/select";
import { accountLabel, type PooledCredential } from "@earendil-works/pi-ai/auth/pool/slots";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { AgentSession } from "../../../core/agent-session.ts";
import { hasInferredWindow } from "../../../core/custom-model.ts";
import { ANTHROPIC_SUBSCRIPTION_PROVIDER_ID } from "../../../core/extensions/builtin/anthropic-subscription/provider-id.ts";
import type { ReadonlyFooterDataProvider } from "../../../core/footer-data-provider.ts";
import { theme } from "../theme/theme.ts";
import { type FooterSegment, planFooterLayout } from "./footer-layout.ts";
import { buildRightLabel, colorRightSide, type RightLabel, type RightLabelInput } from "./footer-right-label.ts";
import { keyText } from "./keybinding-hints.ts";

const FAST_MODE_INDICATOR = "\u26a1 ";

/**
 * Sanitize text for display in a single-line status.
 * Removes newlines, tabs, carriage returns, and other control characters.
 */
function sanitizeStatusText(text: string): string {
	// Replace newlines, tabs, carriage returns with space, then collapse multiple spaces
	return text
		.replace(/[\r\n\t]/g, " ")
		.replace(/ +/g, " ")
		.trim();
}

function sameValues(previous: readonly unknown[], next: readonly unknown[]): boolean {
	if (previous.length !== next.length) return false;
	for (let index = 0; index < previous.length; index++) {
		if (!Object.is(previous[index], next[index])) return false;
	}
	return true;
}

/**
 * Format token counts for footer display using oh-my-pi-style K/M/B abbreviation.
 * Examples: "999", "6.8K", "546K", "1M", "1.5M", "2B".
 */
export function formatTokens(count: number): string {
	const n = Math.round(count);
	if (n < 1_000) return n.toString();
	if (n < 10_000) return `${trim1(n / 1_000)}K`;
	if (n < 1_000_000) return `${Math.round(n / 1_000)}K`;
	if (n < 10_000_000) return `${trim1(n / 1_000_000)}M`;
	if (n < 1_000_000_000) return `${Math.round(n / 1_000_000)}M`;
	if (n < 10_000_000_000) return `${trim1(n / 1_000_000_000)}B`;
	return `${Math.round(n / 1_000_000_000)}B`;
}

/**
 * Mirrors the provider-shown-only-when->1 rule for accounts: the active account
 * name appears only when the provider actually pools more than one slot. The
 * pick shown is the effective pin (CLI > settings > stored, senpi#5983) when
 * present, else the first account of the user order (senpi#3591), else the
 * session's HRW winner - the same ranking the rotation engine uses, so the
 * footer names the slot that will serve. The effective pin only reaches the
 * footer for the Anthropic subscription provider (senpi#6222 review); other
 * pooled providers keep their stored pin even when a slot shares the pin's
 * name. A blocked pin (blockedUntil in the
 * future) is skipped for the first usable slot in that ranking, and the
 * suffix marks the blocked pin (`@B (A blocked until 14:00)`); when every
 * slot is blocked it names the top-ranked slot and marks it blocked instead
 * of silently naming a slot that cannot serve. Block state rides on the
 * stored slots (SlotBlockState); slots without it are treated as usable.
 */
export type AccountFooterOptions = {
	/** Effective pin from CLI/settings, outranking the stored pin (senpi#5983). */
	pinnedAccount?: string;
	/** Override for "now" (tests); defaults to `Date.now()`. */
	now?: number;
};

function formatBlockedUntil(until: number): string {
	const date = new Date(until);
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export function accountFooterSuffix(
	credential: Credential | undefined,
	sessionId: string,
	options: AccountFooterOptions = {},
): string {
	const pooled: PooledCredential | undefined = credential;
	// Only slots the credential can serve with; a mixed pool's other-kind slot never does (senpi#3486).
	const slots = credential ? slotsOfOwnKind(credential) : [];
	if (slots.length < 2) return "";
	const now = options.now ?? Date.now();
	// Block state rides on the stored slots at runtime (SlotBlockState) but
	// is not part of the CredentialSlot type, so read it through unknown.
	const blockedUntilOf = (slot: object): number | undefined =>
		(slot as unknown as { blockedUntil?: number }).blockedUntil;
	const isBlocked = (slot: object): boolean => {
		const until = blockedUntilOf(slot);
		return until !== undefined && until > now;
	};
	const ranked = applyAccountOrder(
		pooled?.order,
		rendezvousOrder(sessionId, slots, (input) => createHash("sha256").update(input).digest().readBigUInt64BE(0)),
	);
	const storedPinned = Object.entries(credential ?? {}).find(([key]) => key === "pinned")?.[1];
	const pinnedName = options.pinnedAccount ?? storedPinned;
	const pinnedSlot = pinnedName === undefined ? undefined : slots.find((slot) => slot.name === pinnedName);
	if (pinnedSlot) {
		if (!isBlocked(pinnedSlot)) return `@${footerAccountLabel(pinnedSlot)}`;
		const until = blockedUntilOf(pinnedSlot) as number;
		const serving = ranked.find((slot) => slot !== pinnedSlot && !isBlocked(slot));
		if (serving)
			return `@${footerAccountLabel(serving)} (${footerAccountLabel(pinnedSlot)} blocked until ${formatBlockedUntil(until)})`;
		return `@${footerAccountLabel(pinnedSlot)} (blocked until ${formatBlockedUntil(until)})`;
	}
	const winner = ranked.find((slot) => !isBlocked(slot)) ?? ranked[0];
	if (winner === undefined) return "";
	if (isBlocked(winner))
		return `@${footerAccountLabel(winner)} (blocked until ${formatBlockedUntil(blockedUntilOf(winner) as number)})`;
	return `@${footerAccountLabel(winner)}`;
}

/**
 * Widest account label the provider segment carries. A label wider than this
 * is truncated with an ellipsis here rather than pushing the whole provider
 * segment past the layout budget, which would drop the account indicator.
 */
const ACCOUNT_FOOTER_MAX_COLUMNS = 24;

function footerAccountLabel(slot: { name: string; displayName?: string }): string {
	return truncateToWidth(accountLabel(slot), ACCOUNT_FOOTER_MAX_COLUMNS, "…");
}

/** Format with up to 1 decimal place, dropping trailing `.0`. */
function trim1(n: number): string {
	const s = n.toFixed(1);
	return s.endsWith(".0") ? s.slice(0, -2) : s;
}

export function formatCwdForFooter(cwd: string, home: string | undefined): string {
	if (!home) return cwd;

	const resolvedCwd = resolve(cwd);
	const resolvedHome = resolve(home);
	const relativeToHome = relative(resolvedHome, resolvedCwd);
	const isInsideHome =
		relativeToHome === "" ||
		(relativeToHome !== ".." && !relativeToHome.startsWith(`..${sep}`) && !isAbsolute(relativeToHome));

	if (!isInsideHome) return cwd;
	return relativeToHome === "" ? "~" : `~${sep}${relativeToHome}`;
}

/** Everything the footer's main line reads besides the component's own flags; see the memo keys in render(). */
interface FooterMainLineInput {
	readonly width: number;
	readonly state: AgentSession["state"];
	readonly usageTotals: ReturnType<AgentSession["sessionManager"]["getUsageTotals"]>;
	readonly contextUsage: ReturnType<AgentSession["getContextUsage"]>;
	readonly pwdRaw: string;
	readonly branch: string | null;
	readonly sessionName: string | undefined;
	readonly usingSubscription: boolean;
	readonly subagentCost: number;
	readonly fastIndicator: string;
	readonly routed: AgentSession["routedModel"];
	readonly pending: AgentSession["pendingModelSwitch"];
	readonly accountSuffix: string;
	readonly availableProviderCount: number;
	/** The active theme instance's `colors` object, which identifies the instance. */
	readonly themeColors: unknown;
	/** `keyText("app.thinking.cycle")` for reasoning models, else "". */
	readonly cycleKey: string;
}

/** Extension statuses on a single line, sorted by key alphabetically and truncated to the width. */
function renderStatusLine(statuses: ReadonlyMap<string, string>, width: number): string | undefined {
	if (statuses.size === 0) return undefined;
	const statusLine = Array.from(statuses.entries())
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([, text]) => sanitizeStatusText(text))
		.join(" ");
	// Truncate to terminal width with dim ellipsis for consistency with footer style
	return truncateToWidth(statusLine, width, theme.fg("dim", "..."));
}

/**
 * Footer component that shows pwd, token stats, and context usage.
 * Computes token/context stats from session, gets git branch and extension statuses from provider.
 */
export class FooterComponent implements Component {
	private session: AgentSession;
	private footerData: ReadonlyFooterDataProvider;
	private autoCompactEnabled = true;
	private compactionDelegated = false;
	private resolveAccountPin: ((sessionId: string) => string | undefined) | undefined;
	// Last-value memos of the render's pure pieces, each keyed on every value its piece reads (see render()).
	private mainLineMemo: { key: readonly unknown[]; line: string } | undefined;
	private statusLineMemo: { key: readonly unknown[]; line: string | undefined } | undefined;
	private rightLabelMemo: { key: readonly unknown[]; label: RightLabel } | undefined;
	private cwdLabelMemo: { cwd: string; home: string | undefined; label: string } | undefined;
	private renderMemo: { mainLine: string; statusLine: string | undefined; lines: string[] } | undefined;

	constructor(
		session: AgentSession,
		footerData: ReadonlyFooterDataProvider,
		options: { resolveAccountPin?: (sessionId: string) => string | undefined } = {},
	) {
		this.session = session;
		this.footerData = footerData;
		this.resolveAccountPin = options.resolveAccountPin;
	}

	setSession(session: AgentSession): void {
		this.session = session;
	}

	setAutoCompactEnabled(enabled: boolean): void {
		this.autoCompactEnabled = enabled;
	}

	/**
	 * Marks the context meter while an external owner (the Claude Agent SDK)
	 * manages compaction natively, so a saturated meter reads as delegated
	 * rather than stalled.
	 */
	setCompactionDelegated(delegated: boolean): void {
		this.compactionDelegated = delegated;
	}

	/** Drop the memoized lines and labels; git branch caching is handled by the provider. */
	invalidate(): void {
		this.mainLineMemo = undefined;
		this.statusLineMemo = undefined;
		this.rightLabelMemo = undefined;
		this.cwdLabelMemo = undefined;
		this.renderMemo = undefined;
	}

	/**
	 * Clean up resources.
	 * Git watcher cleanup now handled by provider.
	 */
	dispose(): void {
		// Git watcher cleanup handled by provider
	}

	render(width: number): string[] {
		const state = this.session.state;

		// O(1) running totals maintained by SessionManager (identical to summing
		// usage over all entries; totals are not branch-scoped).
		const usageTotals = this.session.sessionManager.getUsageTotals();

		// Calculate context usage from session (handles compaction correctly).
		// After compaction, tokens are unknown until the next LLM response.
		const contextUsage = this.session.getContextUsage();
		const pwdRaw = this.cwdLabel(this.session.sessionManager.getCwd(), process.env.HOME || process.env.USERPROFILE);
		const branch = this.footerData.getGitBranch();
		const sessionName = this.session.sessionManager.getSessionName();
		// Kimi Coding is subscription-backed despite using API-key authentication.
		const usingSubscription = state.model
			? state.model.provider === "kimi-coding" || this.session.modelRuntime.isUsingSubscription(state.model.provider)
			: false;
		// The subagent tree's spend (reported by the extension that runs it) follows the session's own,
		// oh-my-pi style: `$0.380 (+1.270)`, so a session that fans out does not look cheaper than it is.
		const subagentCost = this.footerData.getSubagentCost?.() ?? 0;
		const fastIndicator = this.session.isFastModeActive() ? FAST_MODE_INDICATOR : "";
		const routed = this.session.routedModel;
		const pending = this.session.pendingModelSwitch;
		let accountSuffix = "";
		if (state.model) {
			try {
				const sessionId = this.session.sessionManager.getSessionId();
				// The resolver carries the Anthropic CLI/settings pin; resolve
				// it only when the current model uses the Anthropic
				// subscription provider. A same-named slot of another pooled
				// provider (e.g. openai-codex "default") keeps its own stored
				// pin instead (senpi#6222 review).
				const pinnedAccount =
					state.model.provider === ANTHROPIC_SUBSCRIPTION_PROVIDER_ID
						? this.resolveAccountPin?.(sessionId)
						: undefined;
				accountSuffix = accountFooterSuffix(
					this.session.modelRegistry.authStorage.get(state.model.provider),
					sessionId,
					pinnedAccount === undefined ? undefined : { pinnedAccount },
				);
			} catch {
				// The footer must render even when credential storage is unreadable.
			}
		}
		const availableProviderCount = this.footerData.getAvailableProviderCount();
		const extensionStatuses = this.footerData.getExtensionStatuses();
		const themeColors = theme.colors;
		const cycleKey = state.model?.reasoning === true ? keyText("app.thinking.cycle") : "";

		// The main line is a pure function of the values read above except the extension statuses, the width, the
		// active theme instance (each one resolves its own `colors` object) and the thinking-cycle key that
		// buildRightLabel shows for reasoning models; the status line is one of the width, the theme and the
		// statuses. Each line is rebuilt only when a value it reads changes, and equal lines return the previous array.
		const mainLineKey: unknown[] = [
			width,
			themeColors,
			cycleKey,
			usageTotals.cacheRead,
			usageTotals.cacheWrite,
			usageTotals.cost,
			usageTotals.costUnknown,
			usageTotals.latestCacheHitRate,
			contextUsage?.contextWindow,
			contextUsage?.percent,
			contextUsage?.tokens,
			state.model?.contextWindow,
			state.model?.provider,
			state.model?.id,
			state.model?.reasoning,
			state.thinkingLevel,
			pwdRaw,
			branch,
			sessionName,
			usingSubscription,
			subagentCost,
			this.autoCompactEnabled,
			this.compactionDelegated,
			fastIndicator,
			routed?.model.id,
			routed?.thinkingLevel,
			pending?.model.id,
			accountSuffix,
			availableProviderCount,
		];
		let mainLine = this.mainLineMemo;
		if (mainLine === undefined || !sameValues(mainLine.key, mainLineKey)) {
			mainLine = {
				key: mainLineKey,
				line: this.renderMainLine({
					width,
					state,
					usageTotals,
					contextUsage,
					pwdRaw,
					branch,
					sessionName,
					usingSubscription,
					subagentCost,
					fastIndicator,
					routed,
					pending,
					accountSuffix,
					availableProviderCount,
					themeColors,
					cycleKey,
				}),
			};
			this.mainLineMemo = mainLine;
		}

		const statusLineKey: unknown[] = [width, themeColors];
		for (const [key, text] of extensionStatuses) statusLineKey.push(key, text);
		let statusLine = this.statusLineMemo;
		if (statusLine === undefined || !sameValues(statusLine.key, statusLineKey)) {
			statusLine = { key: statusLineKey, line: renderStatusLine(extensionStatuses, width) };
			this.statusLineMemo = statusLine;
		}

		const rendered = this.renderMemo;
		if (rendered !== undefined && rendered.mainLine === mainLine.line && rendered.statusLine === statusLine.line) {
			return rendered.lines;
		}
		const lines = statusLine.line === undefined ? [mainLine.line] : [mainLine.line, statusLine.line];
		this.renderMemo = { mainLine: mainLine.line, statusLine: statusLine.line, lines };
		return lines;
	}

	/**
	 * formatCwdForFooter, reused while (cwd, home) repeat. path.resolve() reads the process cwd for a relative path
	 * (and on Windows for a path without a drive), so a label is kept only when it is a function of (cwd, home)
	 * alone: without a home, or for two POSIX-absolute paths.
	 */
	private cwdLabel(cwd: string, home: string | undefined): string {
		const cached = this.cwdLabelMemo;
		if (cached !== undefined && cached.cwd === cwd && cached.home === home) return cached.label;
		const label = formatCwdForFooter(cwd, home);
		const pure = !home || (sep === "/" && cwd.startsWith("/") && home.startsWith("/"));
		this.cwdLabelMemo = pure ? { cwd, home, label } : undefined;
		return label;
	}

	/**
	 * buildRightLabel is a pure function of its input, the theme instance that colors it and the thinking-cycle key
	 * it shows for reasoning models, so a context or cost change reuses the previous label.
	 */
	private rightLabel(input: RightLabelInput, themeColors: unknown, cycleKey: string): RightLabel {
		const key = [
			themeColors,
			cycleKey,
			input.modelName,
			input.fastIndicator,
			input.routed?.modelId,
			input.routed?.thinkingLevel,
			input.pending?.modelId,
			input.reasoning,
			input.thinkingLevel,
			input.providerPrefix,
			input.separator,
		];
		const cached = this.rightLabelMemo;
		if (cached !== undefined && sameValues(cached.key, key)) return cached.label;
		const label = buildRightLabel(input);
		this.rightLabelMemo = { key, label };
		return label;
	}

	private renderMainLine(input: FooterMainLineInput): string {
		const {
			width,
			state,
			usageTotals,
			contextUsage,
			pwdRaw,
			branch,
			sessionName,
			usingSubscription,
			subagentCost,
			fastIndicator,
			routed,
			pending,
			accountSuffix,
			availableProviderCount,
		} = input;
		const totalCacheRead = usageTotals.cacheRead;
		const totalCacheWrite = usageTotals.cacheWrite;
		const totalCost = usageTotals.cost;
		const latestCacheHitRate = usageTotals.latestCacheHitRate;

		const contextWindow = contextUsage?.contextWindow ?? state.model?.contextWindow ?? 0;
		const contextPercentValue = contextUsage?.percent ?? 0;
		const contextPercent = contextUsage?.percent !== null ? contextPercentValue.toFixed(1) : "?";
		const contextTokens =
			typeof contextUsage?.tokens === "number"
				? formatTokens(contextUsage.tokens)
				: typeof contextUsage?.percent === "number"
					? formatTokens(Math.round((contextWindow * contextUsage.percent) / 100))
					: "?";

		// Segments in priority order: anchors (pwd, branch, context) and the model
		// label always stay; middle stats elide from the right when space runs out.
		// The width ladder itself lives in ./footer-layout.ts.
		const separator = " • ";
		const sepColored = theme.fg("borderMuted", separator);

		const anchor: [FooterSegment, ...FooterSegment[]] = [{ plain: pwdRaw, colored: theme.fg("accent", pwdRaw) }];
		if (branch) anchor.push({ plain: branch, colored: theme.fg("warning", branch) });
		const pwdIndex = 0;

		const dim = (plain: string): FooterSegment => ({ plain, colored: theme.fg("dim", plain) });
		const middle: FooterSegment[] = [];
		if (sessionName) middle.push({ plain: sessionName, colored: theme.fg("muted", sessionName) });
		if ((totalCacheRead > 0 || totalCacheWrite > 0) && latestCacheHitRate !== undefined && latestCacheHitRate >= 10) {
			middle.push(dim(`CH${latestCacheHitRate.toFixed(1)}%`));
		}

		if (totalCost || usageTotals.costUnknown || usingSubscription || subagentCost > 0) {
			const subagentStr = subagentCost > 0 ? ` (+${subagentCost.toFixed(3)})` : "";
			const costStr = `$${totalCost.toFixed(3)}${usageTotals.costUnknown ? "+?" : ""}${usingSubscription ? " (sub)" : ""}${subagentStr}`;
			middle.push({ plain: costStr, colored: theme.fg("success", costStr) });
		}

		const autoIndicator = this.autoCompactEnabled ? " (auto)" : "";
		const delegationIndicator = this.compactionDelegated ? " (SDK)" : "";
		const estimate = state.model && hasInferredWindow(state.model) ? "~" : "";
		const percentage = contextPercent === "?" ? "?" : `${contextPercent}%`;
		const ctxBase = `${contextTokens}/${estimate}${formatTokens(contextWindow)} (${percentage})${autoIndicator}`;
		const colorCtx = (text: string): string =>
			contextPercentValue > 90
				? theme.fg("error", text)
				: contextPercentValue > 70
					? theme.fg("warning", text)
					: theme.fg("muted", text);
		// The delegation marker stays muted even when the saturated meter is
		// error/warning tinted: SDK-owned compaction is expected state, not alarm.
		const makeTail = (withMarker: boolean): FooterSegment => ({
			plain: withMarker ? `${ctxBase}${delegationIndicator}` : ctxBase,
			colored: withMarker ? `${colorCtx(ctxBase)}${theme.fg("muted", delegationIndicator)}` : colorCtx(ctxBase),
		});
		let tail: FooterSegment = makeTail(delegationIndicator !== "");

		// Model label pinned to the right edge; the forms ladder and what each form
		// may cost the left side live in ./footer-right-label.ts.
		const modelName = state.model?.id || "no-model";
		const providerPrefix =
			(availableProviderCount > 1 || accountSuffix !== "") && state.model
				? `(${state.model.provider}${accountSuffix}) `
				: "";
		const rightLabel = this.rightLabel(
			{
				modelName,
				fastIndicator,
				routed: routed ? { modelId: routed.model.id, thinkingLevel: routed.thinkingLevel } : undefined,
				pending: pending ? { modelId: pending.model.id } : undefined,
				reasoning: state.model?.reasoning === true,
				thinkingLevel: state.thinkingLevel || "off",
				providerPrefix,
				separator,
			},
			input.themeColors,
			input.cycleKey,
		);
		const { forms, floor: floorRight, floorRuns } = rightLabel;

		const marker: FooterSegment = { plain: "…", colored: theme.fg("dim", "…") };
		const planWithTail = (tailSegment: FooterSegment) =>
			planFooterLayout({
				width,
				anchor,
				pwdIndex,
				middle,
				tail: tailSegment,
				right: { forms },
				separator,
				minPadding: 2,
				ellipsisMarker: marker,
			});
		let plan = planWithTail(tail);
		// Head elision keeps the string tail, so at narrow widths it can leave a
		// chopped marker fragment like "…SDK)". Render the complete marker or drop
		// it entirely — never a fragment.
		if (
			delegationIndicator !== "" &&
			plan.kind === "left-elided" &&
			!plan.leftPlain.includes(delegationIndicator.trimStart())
		) {
			tail = makeTail(false);
			plan = planWithTail(tail);
		}

		const joinSegments = (segments: readonly FooterSegment[]): { colored: string; width: number } => ({
			colored: segments.map((segment) => segment.colored).join(sepColored),
			width: visibleWidth(segments.map((segment) => segment.plain).join(separator)),
		});

		let left: { colored: string; width: number };
		let right: FooterSegment;
		if (plan.kind === "full") {
			right = forms[plan.rightForm] ?? floorRight;
			left = joinSegments([...anchor, ...middle, tail]);
		} else if (plan.kind === "middle-elided") {
			right = forms[plan.rightForm] ?? floorRight;
			const segments = [...anchor, ...middle.slice(0, plan.keptMiddleCount)];
			if (plan.showMarker) segments.push(marker);
			segments.push(tail);
			left = joinSegments(segments);
		} else if (plan.kind === "pwd-elided") {
			right = forms[plan.rightForm] ?? floorRight;
			const segments: FooterSegment[] = [
				...anchor.map((segment, index) =>
					index === pwdIndex ? { plain: plan.pwdPlain, colored: theme.fg("accent", plan.pwdPlain) } : segment,
				),
				...middle.slice(0, plan.keptMiddleCount),
			];
			if (plan.showMarker) segments.push(marker);
			segments.push(tail);
			left = joinSegments(segments);
		} else if (plan.kind === "left-elided") {
			right = floorRight;
			left = { colored: theme.fg("muted", plan.leftPlain), width: visibleWidth(plan.leftPlain) };
		} else {
			left = { colored: "", width: 0 };
			right = { plain: plan.rightPlain, colored: colorRightSide(floorRuns, plan.rightPlain) };
		}

		const rightWidth = visibleWidth(right.plain);
		const padding = " ".repeat(Math.max(0, width - left.width - rightWidth));
		return left.colored + padding + right.colored;
	}
}
