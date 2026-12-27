import { foldAtLoad, type HistoryReducer } from "../../session-history-reduce.ts";
import { buildNoticeBox } from "../notice/index.ts";
import type {
	BeforeAgentStartEvent,
	BeforeAgentStartEventResult,
	ExtensionAPI,
	ExtensionContext,
	ExtensionHandler,
} from "../types.ts";

const PR_PROMPT_PATTERN = /^\s*You are given one or more GitHub PR URLs:\s*(\S+)/im;
const ISSUE_PROMPT_PATTERN = /^\s*Analyze GitHub issue\(s\):\s*(\S+)/im;

type PromptMatch = {
	kind: "pr" | "issue";
	url: string;
};

type GhMetadata = {
	title?: string;
	author?: {
		login?: string;
		name?: string | null;
	};
};

function extractPromptMatch(prompt: string): PromptMatch | undefined {
	// Both formats name GitHub. Avoid two multiline searches through a large pasted prompt.
	if (!/github/i.test(prompt)) return undefined;
	const prMatch = prompt.match(PR_PROMPT_PATTERN);
	if (prMatch?.[1]) {
		return { kind: "pr", url: prMatch[1].trim() };
	}

	const issueMatch = prompt.match(ISSUE_PROMPT_PATTERN);
	if (issueMatch?.[1]) {
		return { kind: "issue", url: issueMatch[1].trim() };
	}

	return undefined;
}

const latestPromptUrl: HistoryReducer<PromptMatch | undefined> = {
	initial: () => undefined,
	add: (previous, entry) => {
		if (entry.type !== "message" || entry.message.role !== "user") return previous;
		const content = entry.message.content;
		if (!content) return previous;
		const text =
			typeof content === "string"
				? content
				: content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("\n");
		const match = extractPromptMatch(text);
		// A URL substring can otherwise keep the entire prompt alive.
		return match ? structuredClone(match) : previous;
	},
};
foldAtLoad(latestPromptUrl);

async function fetchGhMetadata(
	pi: ExtensionAPI,
	kind: PromptMatch["kind"],
	url: string,
): Promise<GhMetadata | undefined> {
	const args =
		kind === "pr" ? ["pr", "view", url, "--json", "title,author"] : ["issue", "view", url, "--json", "title,author"];

	try {
		const result = await pi.exec("gh", args);
		if (result.code !== 0 || !result.stdout) return undefined;
		return JSON.parse(result.stdout) as GhMetadata;
	} catch {
		return undefined;
	}
}

function formatAuthor(author?: GhMetadata["author"]): string | undefined {
	if (!author) return undefined;
	const name = author.name?.trim();
	const login = author.login?.trim();
	if (name && login) return `${name} (@${login})`;
	if (login) return `@${login}`;
	if (name) return name;
	return undefined;
}

export default function promptUrlWidgetExtension(pi: ExtensionAPI) {
	const setWidget = (ctx: ExtensionContext, match: PromptMatch, title?: string, authorText?: string) => {
		ctx.ui.setWidget("prompt-url", (_tui, thm) =>
			buildNoticeBox(
				{
					title: title ?? match.url,
					tone: "accent",
					why: authorText ?? "Prompt URL detected.",
					extra: [{ text: match.url, tone: "dim" }],
				},
				{ expanded: false },
				thm,
			),
		);
	};

	const applySessionName = (_ctx: ExtensionContext, match: PromptMatch, title?: string) => {
		const label = match.kind === "pr" ? "PR" : "Issue";
		const trimmedTitle = title?.trim();
		const fallbackName = `${label}: ${match.url}`;
		const desiredName = trimmedTitle ? `${label}: ${trimmedTitle} (${match.url})` : fallbackName;
		const currentName = pi.getSessionName()?.trim();
		if (!currentName) {
			pi.setSessionName(desiredName);
			return;
		}
		if (currentName === match.url || currentName === fallbackName) {
			pi.setSessionName(desiredName);
		}
	};

	const onBeforeAgentStart: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult> = async (
		event,
		ctx,
	) => {
		if (event.preview === true || !ctx.hasUI) return;
		const match = extractPromptMatch(event.prompt);
		if (!match) {
			return;
		}

		setWidget(ctx, match);
		applySessionName(ctx, match);
		void fetchGhMetadata(pi, match.kind, match.url).then((meta) => {
			const title = meta?.title?.trim();
			const authorText = formatAuthor(meta?.author);
			setWidget(ctx, match, title, authorText);
			applySessionName(ctx, match, title);
		});
	};
	pi.on("before_agent_start", onBeforeAgentStart, { previewSafe: true });

	const rebuildFromSession = async (ctx: ExtensionContext) => {
		if (!ctx.hasUI) return;

		const match = await ctx.sessionManager.reduceHistory(latestPromptUrl);
		if (!match) {
			ctx.ui.setWidget("prompt-url", undefined);
			return;
		}

		setWidget(ctx, match);
		applySessionName(ctx, match);
		void fetchGhMetadata(pi, match.kind, match.url).then((meta) => {
			const title = meta?.title?.trim();
			const authorText = formatAuthor(meta?.author);
			setWidget(ctx, match, title, authorText);
			applySessionName(ctx, match, title);
		});
	};

	pi.on("session_start", async (_event, ctx) => {
		await rebuildFromSession(ctx);
	});
}
