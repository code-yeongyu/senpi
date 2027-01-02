import { type JsonObject, registerToolArgumentValidator, validateToolArguments } from "@earendil-works/pi-ai";
import type { TSchema } from "typebox";
import { inferEvalLanguage } from "./eval-language-inference.ts";
import { type EvalRunField, evalRunFieldRequiredMessage, normalizeEvalSummary } from "./eval-request.ts";
import { type EvalLanguage, evalLanguageOrder } from "./types.ts";

type EvalArgumentValidator = Parameters<typeof registerToolArgumentValidator>[1];
type EvalArgumentError = NonNullable<EvalArgumentValidator["errors"]>[number];

const RUN_FIELDS: readonly EvalRunField[] = ["language", "code", "summary"];

// A run language inside the quote and whitespace junk a quoting slip leaves around it (senpi#6618).
const JUNK_WRAPPED_LANGUAGE = /^[\s"'`]*(.*?)[\s"'`]*$/su;

/**
 * Owns eval argument validation (senpi#5138). A run call (action omitted or "run") missing a run field fails with
 * one teaching error per missing field, before the generic anyOf validation whose per-branch dump a model cannot act
 * on. Every other call goes through the generic validation and coercion unchanged: a failure there rethrows the generic
 * path's own error, so its message (and the `Received arguments` block) is byte-for-byte what an unregistered schema gets.
 * A run call is repaired first (an empty cell_id dropped, a junk-wrapped language recovered, an inferable one assumed); a repair stands only for a
 * call that validates. `startedLanguages` reads the languages the session has run so far, at each validation.
 */
export function registerEvalArgumentValidator(
	schema: TSchema,
	languages: readonly EvalLanguage[],
	startedLanguages: () => readonly EvalLanguage[],
): void {
	// The same schema under another identity, so the generic path validates it instead of calling back here.
	const generic: TSchema = Object.create(Object.getPrototypeOf(schema), Object.getOwnPropertyDescriptors(schema));
	const genericValidate = (args: unknown): unknown =>
		validateToolArguments(
			{ name: "eval", description: "", parameters: generic },
			{ type: "toolCall", id: "", name: "eval", arguments: args as JsonObject },
		);
	const validate: EvalArgumentValidator = (value) => {
		const callerArguments = structuredClone(value);
		const droppedCellId = dropEmptyRunCellId(value);
		const repair = repairRunLanguage(value, languages);
		const inferred = assumeInferableLanguage(value, languages, startedLanguages(), repair === "unknown-name");
		const missing = missingRunFieldErrors(value, languages);
		if (missing.length > 0) {
			validate.errors = missing;
			return false;
		}
		let coerced: unknown;
		try {
			// Throws the generic validation error unchanged when the call is invalid for any other reason.
			coerced = genericValidate(value);
		} catch (error) {
			// A repair stands only for a call that validates; otherwise report what the caller sent.
			if (droppedCellId || repair !== undefined || inferred) genericValidate(callerArguments);
			throw error;
		}
		// A registered validator's input is what the caller returns, so the generic coercion lands in place.
		if (isRecord(value) && isRecord(coerced)) {
			for (const key of Object.keys(value)) delete value[key];
			Object.assign(value, coerced);
			// Execution infers the language itself and reports it; left here it would read as the caller's own choice in
			// the copy of these arguments that runs (senpi#9333).
			if (inferred) delete value.language;
		}
		validate.errors = null;
		return true;
	};
	registerToolArgumentValidator(schema, validate);
}

/**
 * A run language wrapped in quote or whitespace junk (`js"`, ` 'py' `) is that language when it is enabled ("recovered").
 * Any other string that is not a language is removed, so the missing-language teaching error replaces the generic anyOf
 * dump (senpi#6618): "empty" when nothing but junk was sent, "unknown-name" when it names something else. An exact
 * language, enabled or not, is left to the schema (undefined).
 */
function repairRunLanguage(
	value: unknown,
	languages: readonly EvalLanguage[],
): "recovered" | "empty" | "unknown-name" | undefined {
	if (!isRunCall(value)) return undefined;
	const language = value.language;
	if (typeof language !== "string" || evalLanguageOrder.some((known) => known === language)) return undefined;
	const token = JUNK_WRAPPED_LANGUAGE.exec(language)?.[1];
	const enabled = languages.find((candidate) => candidate === token);
	if (enabled !== undefined) {
		value.language = enabled;
		return "recovered";
	}
	delete value.language;
	return token === "" ? "empty" : "unknown-name";
}

/**
 * Assumes the language an omitted run language would be filled with (senpi#5154), so the missing-field check and the
 * generic validation judge the call that will run. An explicit language is never changed here. After a name that is no
 * language only the code itself may answer: the session or the enabled languages could contradict what the call says.
 */
function assumeInferableLanguage(
	value: unknown,
	languages: readonly EvalLanguage[],
	startedLanguages: readonly EvalLanguage[],
	onlyFromCode: boolean,
): boolean {
	if (!isRunCall(value) || !isMissing("language", value.language)) return false;
	const inference = inferEvalLanguage(value.code, languages, startedLanguages);
	if (inference === undefined || (onlyFromCode && inference.basis !== "code-markers")) return false;
	value.language = inference.language;
	return true;
}

/**
 * Drops an empty cell_id from a run call (senpi#9330). cell_id addresses a cell for peek and stop and a run never reads
 * it, so an empty one says nothing about the run; peek and stop keep theirs and still fail on it.
 */
function dropEmptyRunCellId(value: unknown): boolean {
	if (!isRunCall(value) || value.cell_id !== "") return false;
	delete value.cell_id;
	return true;
}

function missingRunFieldErrors(value: unknown, languages: readonly EvalLanguage[]): EvalArgumentError[] {
	if (!isRunCall(value)) return [];
	return RUN_FIELDS.filter((field) => isMissing(field, value[field])).map((field) => ({
		instancePath: "",
		keyword: "required",
		message: evalRunFieldRequiredMessage(field, languages),
		params: { missingProperty: field },
	}));
}

function isMissing(field: EvalRunField, value: unknown): boolean {
	if (value === undefined || value === null) return true;
	return field === "summary" && typeof value === "string" && normalizeEvalSummary(value) === undefined;
}

/** A run call: an arguments object whose action is omitted or "run". */
function isRunCall(value: unknown): value is Record<string, unknown> {
	return isRecord(value) && (value.action === undefined || value.action === "run");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
