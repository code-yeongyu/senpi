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
import { isActivityStatus, isRedundantStatus } from "./activity-status.ts";
import { paintGauge } from "./gauge.ts";
import { type FooterSegment, pickUsageForm, planFooterLayout } from "./footer-layout.ts";
import { buildRightLabel, colorRightSide, type RightLabel, type RightLabelInput } from "./footer-right-label.ts";
import { keyText } from "./keybinding-hints.ts";

/** Names the model that answers instead of the chosen one. */
export const FALLBACK_STATUS_KEY = "fallback";
const FAST_MODE_INDICATOR = "\u26a1 ";
const SECTION_SEPARATOR = " \u2022 ";
/** Minimum gap between the left and the right block of a footer line. */
const MIN_PADDING = 2;

function joinSections(segments: readonly FooterSegment[]): FooterSegment {
	return {
		plain: segments.map((segment) => segment.plain).join(SECTION_SEPARATOR),
		colored: segments.map((segment) => segment.colored).join(theme.fg("borderMuted", SECTION_SEPARATOR)),
	};
}

/** The directory name stands out; the path leading to it recedes. */
function pathSegment(plain: string): FooterSegment {
	const nameStart = plain.lastIndexOf(sep) + 1;
	const name = plain.slice(nameStart);
	if (nameStart === 0 || name === "") return { plain, colored: theme.bold(theme.fg("accent", plain)) };
	return {
		plain,
		colored: `${theme.fg("muted", plain.slice(0, nameStart))}${theme.bold(theme.fg("accent", name))}`,
	};
}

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

/** Everything the footer's usage line reads besides the component's own flags; see the memo keys in render(). */
interface FooterUsageLineInput {
	readonly width: number;
	readonly state: AgentSession["state"];
	readonly usageTotals: ReturnType<AgentSession["sessionManager"]["getUsageTotals"]>;
	readonly contextUsage: ReturnType<AgentSession["getContextUsage"]>;
	readonly usingSubscription: boolean;
	readonly subagentCost: number;
	readonly statuses: ReadonlyMap<string, string>;
}

/** Everything the footer's main line reads; see the memo keys in render(). */
interface FooterMainLineInput {
	readonly width: number;
	readonly state: AgentSession["state"];
	readonly pwdRaw: string;
	readonly branch: string | null;
	readonly sessionName: string | undefined;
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

/**
 * Extension statuses sorted by key alphabetically. A status may bring its own styling, so its text is only tinted.
 * A key that starts with a space sorts first and is a badge: it is drawn in the full text color, not muted.
 * A model fallback comes before everything else, so that a narrow terminal cuts the others and not the warning.
 */
function statusSection(statuses: ReadonlyMap<string, string>): FooterSegment {
	return joinSections(
		Array.from(statuses.entries())
			.sort(
				([a], [b]) => Number(b === FALLBACK_STATUS_KEY) - Number(a === FALLBACK_STATUS_KEY) || a.localeCompare(b),
			)
			.map(([key, text]) => {
				const plain = sanitizeStatusText(text);
				const color = key === FALLBACK_STATUS_KEY ? "warning" : key.startsWith(" ") ? "text" : "muted";
				return { plain, colored: theme.fg(color, plain) };
			}),
	);
}

/**
 * Footer component: the main line says where the session runs (pwd, branch, name) and on which model, the usage
 * line below it shows the extension statuses, with the context meter, cost and cache hit rate at the right edge.
 * Computes token/context stats from session, gets git branch and extension statuses from provider.
 */
export class FooterComponent implements Component {
	private session: AgentSession;
	private footerData: ReadonlyFooterDataProvider;
	private autoCompactEnabled = true;
	private compactionDelegated = false;
	private throughput: string | undefined;
	private resolveAccountPin: ((sessionId: string) => string | undefined) | undefined;
	private activityShownElsewhere: (() => boolean) | undefined;
	// Last-value memos of the render's pure pieces, each keyed on every value its piece reads (see render()).
	private mainLineMemo: { key: readonly unknown[]; line: string } | undefined;
	private usageLineMemo: { key: readonly unknown[]; line: string } | undefined;
	private rightLabelMemo: { key: readonly unknown[]; label: RightLabel } | undefined;
	private cwdLabelMemo: { cwd: string; home: string | undefined; label: string } | undefined;
	private renderMemo: { mainLine: string; usageLine: string; lines: string[] } | undefined;

	constructor(
		session: AgentSession,
		footerData: ReadonlyFooterDataProvider,
		options: {
			resolveAccountPin?: (sessionId: string) => string | undefined;
			/** True while the prompt's border draws the activity statuses, which the footer then leaves out. */
			activityShownElsewhere?: () => boolean;
		} = {},
	) {
		this.session = session;
		this.footerData = footerData;
		this.resolveAccountPin = options.resolveAccountPin;
		this.activityShownElsewhere = options.activityShownElsewhere;
	}

	setSession(session: AgentSession): void {
		if (session !== this.session) this.throughput = undefined;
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

	/** Output tokens per second of the running or last turn; undefined hides the figure. */
	setThroughput(tokensPerSecond: number | undefined): void {
		this.throughput =
			tokensPerSecond === undefined ? undefined : tokensPerSecond.toFixed(tokensPerSecond < 10 ? 1 : 0);
	}

	/** Drop the memoized lines and labels; git branch caching is handled by the provider. */
	invalidate(): void {
		this.mainLineMemo = undefined;
		this.usageLineMemo = undefined;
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
		const activityShownElsewhere = this.activityShownElsewhere?.() ?? false;
		const extensionStatuses = new Map(
			[...this.footerData.getExtensionStatuses()].filter(
				([key]) => !isRedundantStatus(key) && !(activityShownElsewhere && isActivityStatus(key)),
			),
		);
		const themeColors = theme.colors;
		const cycleKey = state.model?.reasoning === true ? keyText("app.thinking.cycle") : "";

		// Each line is a pure function of the values in its key: the width, the active theme instance (each one
		// resolves its own `colors` object) and what that line shows, including the thinking-cycle key that
		// buildRightLabel shows for reasoning models. A line is rebuilt only when a value it reads changes, so a
		// ticking status leaves the main line alone, and equal lines return the previous array.
		const mainLineKey: unknown[] = [
			width,
			themeColors,
			cycleKey,
			state.model?.provider,
			state.model?.id,
			state.model?.reasoning,
			state.thinkingLevel,
			pwdRaw,
			branch,
			sessionName,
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
					pwdRaw,
					branch,
					sessionName,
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

		const usageLineKey: unknown[] = [
			width,
			themeColors,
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
			usingSubscription,
			subagentCost,
			this.autoCompactEnabled,
			this.compactionDelegated,
			this.throughput,
		];
		for (const [key, text] of extensionStatuses) usageLineKey.push(key, text);
		let usageLine = this.usageLineMemo;
		if (usageLine === undefined || !sameValues(usageLine.key, usageLineKey)) {
			usageLine = {
				key: usageLineKey,
				line: this.renderUsageLine({
					width,
					state,
					usageTotals,
					contextUsage,
					usingSubscription,
					subagentCost,
					statuses: extensionStatuses,
				}),
			};
			this.usageLineMemo = usageLine;
		}

		const rendered = this.renderMemo;
		if (rendered !== undefined && rendered.mainLine === mainLine.line && rendered.usageLine === usageLine.line) {
			return rendered.lines;
		}
		const lines = [mainLine.line, usageLine.line];
		this.renderMemo = { mainLine: mainLine.line, usageLine: usageLine.line, lines };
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

	private renderUsageLine(input: FooterUsageLineInput): string {
		const { width, state, usageTotals, contextUsage, usingSubscription, subagentCost, statuses } = input;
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

		// Stats beside the context meter, in priority order: the last one yields first when space runs out.
		const stats: FooterSegment[] = [];
		if (this.throughput !== undefined) {
			stats.push({
				plain: `${this.throughput} TPS`,
				colored: theme.bold(theme.fg("text", this.throughput)) + theme.fg("dim", " TPS"),
			});
		}
		if (totalCost || usageTotals.costUnknown || usingSubscription || subagentCost > 0) {
			const amount = `$${totalCost.toFixed(3)}${usageTotals.costUnknown ? "+?" : ""}`;
			const notes = `${usingSubscription ? " (sub)" : ""}${subagentCost > 0 ? ` (+${subagentCost.toFixed(3)})` : ""}`;
			stats.push({ plain: amount + notes, colored: theme.fg("muted", amount) + theme.fg("dim", notes) });
		}
		if ((totalCacheRead > 0 || totalCacheWrite > 0) && latestCacheHitRate !== undefined && latestCacheHitRate >= 10) {
			const cacheStr = `CH ${Math.round(latestCacheHitRate)}%`;
			stats.push({ plain: cacheStr, colored: theme.fg("dim", cacheStr) });
		}

		const autoIndicator = this.autoCompactEnabled ? " (auto)" : "";
		const delegationIndicator = this.compactionDelegated ? " (SDK)" : "";
		const estimate = state.model && hasInferredWindow(state.model) ? "~" : "";
		const percentage = contextPercent === "?" ? "?" : `${contextPercent}%`;
		const ctxTokens = `${contextTokens}/${estimate}${formatTokens(contextWindow)} `;
		const ctxPercent = `(${percentage})`;
		const gaugeColor = contextPercentValue > 90 ? "error" : contextPercentValue > 70 ? "warning" : "success";
		// The markers stay dim even when the saturated meter is error/warning
		// tinted: SDK-owned compaction is expected state, not alarm.
		const meter = (markers: string, pad: string): FooterSegment => {
			const parts = [{ text: pad + ctxTokens }, { text: ctxPercent + pad, bold: true }];
			const notes = markers.slice(pad.length);
			return {
				plain: pad + ctxTokens + ctxPercent + pad + notes,
				colored: paintGauge(parts, contextPercentValue / 100, gaugeColor) + theme.fg("dim", notes),
			};
		};
		const markers = autoIndicator + delegationIndicator;
		const context = meter(markers, " ");
		// The stats yield first, then the padding. The (SDK) marker is dropped whole in
		// the last form, never cut into a fragment.
		const forms: [FooterSegment, ...FooterSegment[]] = [joinSections([context, ...stats])];
		for (let kept = stats.length - 1; kept >= 0; kept--) forms.push(joinSections([context, ...stats.slice(0, kept)]));
		forms.push(meter(markers, ""));
		if (delegationIndicator !== "") forms.push(meter(autoIndicator, ""));

		const ellipsis = theme.fg("dim", "…");
		const status = statusSection(statuses);
		const right = pickUsageForm({ width, forms, statusWidth: visibleWidth(status.plain), minPadding: MIN_PADDING });
		const rightWidth = visibleWidth(right.plain);
		if (rightWidth > width) return truncateToWidth(right.colored, width, ellipsis);
		const statusBudget = width - rightWidth - MIN_PADDING;
		const left = statusBudget < 1 ? "" : truncateToWidth(status.colored, statusBudget, ellipsis);
		return left + " ".repeat(width - visibleWidth(left) - rightWidth) + right.colored;
	}

	private renderMainLine(input: FooterMainLineInput): string {
		const {
			width,
			state,
			pwdRaw,
			branch,
			sessionName,
			fastIndicator,
			routed,
			pending,
			accountSuffix,
			availableProviderCount,
		} = input;

		// The pwd, branch and model label always stay; the session name yields when
		// space runs out. The width ladder itself lives in ./footer-layout.ts.
		const anchor: [FooterSegment, ...FooterSegment[]] = [pathSegment(pwdRaw)];
		if (branch) anchor.push({ plain: branch, colored: theme.fg("warning", branch) });
		const pwdIndex = 0;
		const middle: FooterSegment[] = sessionName
			? [{ plain: sessionName, colored: theme.fg("muted", sessionName) }]
			: [];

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
				separator: SECTION_SEPARATOR,
			},
			input.themeColors,
			input.cycleKey,
		);
		const { forms, floor: floorRight, floorRuns } = rightLabel;

		const marker: FooterSegment = { plain: "…", colored: theme.fg("dim", "…") };
		const plan = planFooterLayout({
			width,
			anchor,
			pwdIndex,
			middle,
			right: { forms },
			separator: SECTION_SEPARATOR,
			minPadding: MIN_PADDING,
			ellipsisMarker: marker,
		});

		let left: FooterSegment;
		let right: FooterSegment;
		if (plan.kind === "full") {
			right = forms[plan.rightForm] ?? floorRight;
			left = joinSections([...anchor, ...middle]);
		} else if (plan.kind === "middle-elided") {
			right = forms[plan.rightForm] ?? floorRight;
			const segments = [...anchor, ...middle.slice(0, plan.keptMiddleCount)];
			if (plan.showMarker) segments.push(marker);
			left = joinSections(segments);
		} else if (plan.kind === "pwd-elided") {
			right = forms[plan.rightForm] ?? floorRight;
			const segments: FooterSegment[] = [
				...anchor.map((segment, index) => (index === pwdIndex ? pathSegment(plan.pwdPlain) : segment)),
				...middle.slice(0, plan.keptMiddleCount),
			];
			if (plan.showMarker) segments.push(marker);
			left = joinSections(segments);
		} else if (plan.kind === "left-elided") {
			right = floorRight;
			left = { plain: plan.leftPlain, colored: theme.fg("muted", plan.leftPlain) };
		} else {
			left = { plain: "", colored: "" };
			right = { plain: plan.rightPlain, colored: colorRightSide(floorRuns, plan.rightPlain) };
		}

		const padding = " ".repeat(Math.max(0, width - visibleWidth(left.plain) - visibleWidth(right.plain)));
		return left.colored + padding + right.colored;
	}
}
