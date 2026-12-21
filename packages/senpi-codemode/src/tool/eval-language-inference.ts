import type { EvalLanguage } from "./types.ts";

/**
 * Why an omitted run language was filled: the only enabled kernel, unambiguous code markers (senpi#5154), or the only
 * language the session has run so far (senpi#9338).
 */
export type EvalLanguageInferenceBasis = "only-enabled-language" | "code-markers" | "session-language";

export interface EvalLanguageInference {
	readonly language: EvalLanguage;
	readonly basis: EvalLanguageInferenceBasis;
}

interface LanguageSignals {
	/** Any one of these fills the language when the other language shows no signal at all. */
	readonly strong: readonly RegExp[];
	/** These never fill; they only veto a fill for the other language. */
	readonly weak: readonly RegExp[];
}

const PYTHON_IDENTIFIER = "[A-Za-z_]\\w*";
const PYTHON_MODULE = `${PYTHON_IDENTIFIER}(?:\\.${PYTHON_IDENTIFIER})*`;
const PYTHON_IMPORT_ITEM = `${PYTHON_MODULE}(?:[ \\t]+as[ \\t]+${PYTHON_IDENTIFIER})?`;

const SIGNALS: Readonly<Record<"js" | "py", LanguageSignals>> = {
	py: {
		strong: [
			/^[ \t]*def[ \t]+[A-Za-z_]\w*[ \t]*\(/mu,
			new RegExp(
				`^[ \\t]*import[ \\t]+${PYTHON_IMPORT_ITEM}(?:[ \\t]*,[ \\t]*${PYTHON_IMPORT_ITEM})*[ \\t]*$`,
				"mu",
			),
			new RegExp(`^[ \\t]*from[ \\t]+\\.*${PYTHON_MODULE}[ \\t]+import[ \\t]+[\\w(*]`, "mu"),
		],
		weak: [
			/\b(?:None|True|False|elif|lambda|self)\b/u,
			/^[ \t]*(?:if|elif|else|for|while|with|try|except|finally|class|async[ \t]+def)\b.*:[ \t]*(?:#.*)?$/mu,
			/^[ \t]*#/mu,
		],
	},
	js: {
		strong: [
			// `print(` is a prelude helper in both runtimes, so it is no signal at all; these forms are JS-only.
			/\bawait[ \t]+[A-Za-z_$][\w$.]*[ \t]*\(/u,
			/`/u,
			/(?<![\w.$])(?:JSON|Object|Array)\.[A-Za-z_$]/u,
			/^[ \t]*(?:const|let)[ \t]+[A-Za-z_$[{]/mu,
			/=>/u,
			/\bconsole\.log\(/u,
			/^[ \t]*import[ \t].*\bfrom[ \t]*["']/mu,
			/^[ \t]*import[ \t]*["']/mu,
		],
		weak: [
			/\b(?:null|undefined|function|var|typeof|new)\b/u,
			/===|!==|&&|\|\||\+\+/u,
			/;[ \t]*$/mu,
			/^[ \t]*\/\//mu,
			/[{}][ \t]*$/mu,
		],
	},
};

function signals(code: string, language: "js" | "py"): { readonly strong: boolean; readonly any: boolean } {
	const { strong, weak } = SIGNALS[language];
	const hasStrong = strong.some((pattern) => pattern.test(code));
	return { strong: hasStrong, any: hasStrong || weak.some((pattern) => pattern.test(code)) };
}

/**
 * Classifies a cell body as js or py only on a strong marker of one language with no signal of the other;
 * anything else, including any conflicting signal, is unclassified.
 */
export function classifyEvalCode(code: string): "js" | "py" | undefined {
	const py = signals(code, "py");
	const js = signals(code, "js");
	if (py.strong && !js.any) return "py";
	if (js.strong && !py.any) return "js";
	return undefined;
}

/**
 * The language an omitted run language may be filled with: the only enabled kernel, or, when exactly js and py are
 * enabled, the classified code, or else the only language the session has run (`startedLanguages`) when the code shows
 * no sign of the other one: that kernel holds the state such a cell most likely means. Any other case returns undefined
 * and the caller keeps its teaching error.
 */
export function inferEvalLanguage(
	code: unknown,
	languages: readonly EvalLanguage[],
	startedLanguages: readonly EvalLanguage[] = [],
): EvalLanguageInference | undefined {
	const [only] = languages;
	if (languages.length === 1 && only !== undefined) return { language: only, basis: "only-enabled-language" };
	if (languages.length !== 2 || !languages.includes("js") || !languages.includes("py")) return undefined;
	if (typeof code !== "string") return undefined;
	const classified = classifyEvalCode(code);
	if (classified !== undefined) return { language: classified, basis: "code-markers" };
	const [session] = startedLanguages;
	if (startedLanguages.length !== 1 || (session !== "js" && session !== "py")) return undefined;
	if (signals(code, session === "js" ? "py" : "js").any) return undefined;
	return { language: session, basis: "session-language" };
}

const BASIS_LABELS: Readonly<Record<EvalLanguageInferenceBasis, string>> = {
	"only-enabled-language": "ONLY ENABLED",
	"code-markers": "CODE MARKERS",
	"session-language": "SESSION",
};

/** The line an inferred-language result leads with: short and loud, so the model sees which language ran and why. */
export function evalLanguageInferredNote(language: EvalLanguage, basis: EvalLanguageInferenceBasis): string {
	return `**LANGUAGE OMITTED: RAN AS ${language.toUpperCase()} (${BASIS_LABELS[basis]}). PASS LANGUAGE.**`;
}
