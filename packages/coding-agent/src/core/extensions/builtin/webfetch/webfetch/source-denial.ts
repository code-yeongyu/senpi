import { WebfetchSourceDeniedError } from "./errors.ts";

// Markup only a bot-challenge interstitial carries (Cloudflare's challenge page, PerimeterX, DataDome's captcha
// delivery) and the titles such pages use. Either counts only on a short page, so an article that discusses CAPTCHAs
// stays source content. Cloudflare's passive detection script (`challenge-platform/scripts/jsd`) is not the
// interstitial, which loads `challenge-platform/.../orchestrate/chl_page`.
const CHALLENGE_MARKUP =
	/cf-challenge|challenge-platform\/[^"'\s]*orchestrate\/chl_page|__cf_chl_|cf_chl_opt|px-captcha|captcha-delivery\.com/i;
// Markup an ordinary page carries too (a form CAPTCHA widget on a sign-in page, DataDome's passive tag): a challenge
// sign only on a response the server refused.
const REFUSED_CHALLENGE_MARKUP = /g-recaptcha|h-captcha|datadome/i;
const CHALLENGE_TITLE =
	/<title[^>]*>\s*(?:just a moment|attention required|access denied|verify you are human|are you a robot|security check)/i;
const MAX_CHALLENGE_TEXT_CHARS = 2000;
const MAX_EXCERPT_CHARS = 400;
const NOT_SOURCE_CONTENT = "The response is not source content: do not cite or summarize it as fetched";

export interface FetchedSource {
	readonly url: string;
	readonly finalUrl: string;
	readonly status: number;
	readonly raw: string;
	readonly isHtml: boolean;
	readonly text: string;
	/** `skipped` already explains an empty app shell; after `read`, a browser is no longer a next step. */
	readonly browserRead: "read" | "skipped" | "not-tried";
}

interface Denial {
	readonly reason: string;
	/** Whether a real browser may get the page that this request was refused. */
	readonly browserMayRead: boolean;
}

export function assertSourceRetrieved(source: FetchedSource): void {
	const denial = findDenial(source);
	if (denial === undefined) return;
	const where = source.finalUrl === source.url ? source.url : `${source.url} (final URL ${source.finalUrl})`;
	const excerpt = visibleText(source).replace(/\s+/g, " ").trim().slice(0, MAX_EXCERPT_CHARS);
	throw new WebfetchSourceDeniedError(
		[
			`Failed source: ${where} was not retrieved: ${denial.reason}.`,
			...(denial.browserMayRead && source.browserRead !== "read"
				? [
						`${NOT_SOURCE_CONTENT}.`,
						'Next step: load the `ultimate-browsing` skill right now and read this URL with it. For the real browser, use the `doriwright` or `omowright` skill. When `browser-skill` is installed, call its `connectRanked({ name: ... })` first: it drives omowright through remote Aside, then BrowserSkill, before local fallbacks. For a local-only setup, call `connectBrowser({ allow: ["aside", "bsk", "cloak"] })`: this tries Aside first, then BrowserSkill, then CloakBrowser. Do not restrict it to `cloak`, and if an engine is unavailable or challenged, continue through the remaining engines. If you have neither skill, use `browser`. If you have none of these skills, use any other browser tool you have. Use a browser that is signed in as the user only for a page the user asked for, or if the user agrees. Tell the user this source could not be read only if that fails too or you have no browser, and say what you tried.',
					]
				: [`${NOT_SOURCE_CONTENT}, and tell the user this source could not be read.`]),
			...(excerpt === ""
				? []
				: [`Diagnostic excerpt of the response (not source content): ${JSON.stringify(excerpt)}`]),
		].join("\n"),
	);
}

function findDenial(source: FetchedSource): Denial | undefined {
	const visible = visibleText(source);
	const challenge =
		source.isHtml &&
		visible.length <= MAX_CHALLENGE_TEXT_CHARS &&
		(CHALLENGE_MARKUP.test(source.raw) ||
			CHALLENGE_TITLE.test(source.raw) ||
			(source.status >= 400 && REFUSED_CHALLENGE_MARKUP.test(source.raw)));
	const denied = (why: string, browserMayRead: boolean): Denial => ({
		reason: `HTTP ${source.status}, ${why}`,
		browserMayRead,
	});
	if (challenge) return denied("bot challenge", true);
	if (source.status === 429) return denied("rate limited", false);
	if (source.status === 401 || source.status === 403) return denied("access denied", true);
	if (source.status >= 400) return denied("request failed", source.status < 500);
	if (visible.trim() === "" && source.browserRead !== "skipped") return denied("no readable content", false);
	return undefined;
}

function visibleText(source: FetchedSource): string {
	if (!source.isHtml || source.text !== source.raw) return source.text;
	return source.raw.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>|<[^>]+>/gi, " ");
}
