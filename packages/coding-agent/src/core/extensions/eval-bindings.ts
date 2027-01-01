import type { ImageContent, JsonValue } from "@earendil-works/pi-ai";
import { allToolNames } from "../tools/index.ts";
import { ownedBy } from "./extension-handle-ledger.ts";
import { isKernelGlobalReserved } from "./kernel-prelude.ts";
import type { Extension, KernelPreludeContribution, RegisteredTool } from "./types.ts";

/** Host-issued identity of one cell. Never take these fields from kernel arguments. */
export interface EvalBindingScope {
	readonly sessionId: string;
	readonly generation: number;
	readonly cellId: string;
	readonly turnIndex: number;
	readonly scopeId: string;
	readonly signal: AbortSignal;
	/**
	 * Host-owned resource keys, stable until aborted. Older hosts may omit these.
	 * Subscribe once per resource, not per call. Use signal above for in-flight calls.
	 */
	readonly lifecycle?: {
		/** Cancel leftover input on cell_end, cell_error, interrupt or enclosing turn/session end. */
		readonly cell: AbortSignal;
		/** Share handles and release leases once at turn_end, interrupt or session shutdown. */
		readonly turn: AbortSignal;
		/** Invalidated on reset of this language's kernel. */
		readonly kernel: AbortSignal;
		/** Discard observation baselines on compaction, even within a turn. */
		readonly context: AbortSignal;
		/** Ends with session_end or subagent_end. */
		readonly session: AbortSignal;
	};
}

export interface EvalBindingInfo extends Omit<KernelPreludeContribution, "exports"> {
	/** The single global installed by both bootstraps. */
	readonly name: string;
}

export interface EvalBinding extends EvalBindingInfo {
	dispatch(input: JsonValue, scope: EvalBindingScope): Promise<JsonValue | ImageContent>;
}

export class EvalBindingError extends Error {
	override readonly name = "EvalBindingError";
	readonly bindingName: string;
	readonly code: "invalid" | "reserved" | "duplicate" | "tool_collision" | "unknown" | "wrong_session";

	constructor(bindingName: string, code: EvalBindingError["code"]) {
		super(`Eval binding "${bindingName}": ${code}`);
		this.bindingName = bindingName;
		this.code = code;
	}
}

// Keep legacy tool projection rules unchanged. Standalone names must work as bare identifiers in both languages.
const additionalGlobals = Object.freeze([
	"wait",
	"handle",
	"packages",
	"require",
	"createRequire",
	"globalThis",
	"eval",
	"console",
	"process",
	"Bun",
	"tool_search",
]);
const keywords = Object.freeze([
	"and",
	"as",
	"assert",
	"async",
	"await",
	"break",
	"case",
	"catch",
	"class",
	"const",
	"continue",
	"debugger",
	"def",
	"default",
	"del",
	"delete",
	"do",
	"elif",
	"else",
	"enum",
	"except",
	"export",
	"extends",
	"false",
	"False",
	"finally",
	"for",
	"from",
	"function",
	"global",
	"if",
	"implements",
	"import",
	"in",
	"instanceof",
	"interface",
	"is",
	"lambda",
	"let",
	"new",
	"None",
	"nonlocal",
	"not",
	"null",
	"or",
	"package",
	"pass",
	"private",
	"protected",
	"public",
	"raise",
	"return",
	"static",
	"super",
	"switch",
	"this",
	"throw",
	"true",
	"True",
	"try",
	"typeof",
	"var",
	"void",
	"while",
	"with",
	"yield",
]);

/** One registry per extension runtime. Only successful factories enter the catalog. */
export class EvalBindingRegistry {
	readonly #owners: Extension[] = [];
	readonly #bindings = new Map<string, EvalBinding>();
	readonly #retired = new AbortController();

	stage(owner: Extension, binding: EvalBinding): void {
		const { name, documentation, javascript, python, dispatch } = binding;
		if (
			typeof name !== "string" ||
			!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(name) ||
			![documentation, javascript, python].every((value) => typeof value === "string" && value.trim()) ||
			typeof dispatch !== "function"
		) {
			throw new EvalBindingError(name, "invalid");
		}
		// The JavaScript bootstrap skips existing globals; check presence without invoking getters.
		if (
			name in globalThis ||
			isKernelGlobalReserved(name) ||
			additionalGlobals.includes(name) ||
			keywords.includes(name)
		)
			throw new EvalBindingError(name, "reserved");
		const builtinTools: ReadonlySet<string> = allToolNames;
		if (builtinTools.has(name)) throw new EvalBindingError(name, "tool_collision");
		if (owner.evalBindings?.has(name)) throw new EvalBindingError(name, "duplicate");
		this.#checkName(owner, name);
		owner.evalBindings ??= new Map();
		owner.evalBindings.set(name, { name, documentation, javascript, python, dispatch: ownedBy(owner, dispatch) });
	}

	#checkName(owner: Extension, name: string): void {
		if (this.#bindings.has(name)) throw new EvalBindingError(name, "duplicate");
		for (const extension of [...this.#owners, owner]) {
			if (extension.tools.has(name)) throw new EvalBindingError(name, "tool_collision");
			for (const { definition } of extension.tools.values()) {
				if (definition.kernelPrelude?.exports.includes(name)) throw new EvalBindingError(name, "tool_collision");
			}
		}
	}

	checkTool(owner: Extension, { definition }: RegisteredTool): void {
		if (!this.#bindings.size && !owner.evalBindings?.size) return;
		for (const name of [definition.name, ...(definition.kernelPrelude?.exports ?? [])]) {
			if (this.#bindings.has(name) || owner.evalBindings?.has(name))
				throw new EvalBindingError(name, "tool_collision");
		}
	}

	/** Recheck after an async factory: a peer may have committed while it awaited. */
	validate(owner: Extension): void {
		for (const name of owner.evalBindings?.keys() ?? []) this.#checkName(owner, name);
		for (const tool of owner.tools.values()) this.checkTool(owner, tool);
	}

	publish(owner: Extension): void {
		this.#owners.push(owner);
		for (const [name, binding] of owner.evalBindings ?? []) this.#bindings.set(name, binding);
	}

	/** The runner may exclude a loaded extension (e.g. after trust resolution). */
	bind(owners: readonly Extension[]): void {
		this.#owners.length = 0;
		this.#bindings.clear();
		for (const owner of owners) {
			this.validate(owner);
			this.publish(owner);
		}
	}

	list(): EvalBindingInfo[] {
		return Array.from(this.#bindings.values(), ({ name, documentation, javascript, python }) => ({
			name,
			documentation,
			javascript,
			python,
		}));
	}

	async dispatch(name: string, input: JsonValue, scope: EvalBindingScope): Promise<JsonValue | ImageContent> {
		const binding = this.#bindings.get(name);
		if (!binding) throw new EvalBindingError(name, "unknown");
		const signal = AbortSignal.any([this.#retired.signal, scope.signal]);
		signal.throwIfAborted();
		// Not checked again after this: the handler has acted by then, and an abort must not hide its answer (senpi#9693).
		return binding.dispatch(input, { ...scope, signal });
	}

	invalidate(): void {
		this.#retired.abort();
		this.bind([]);
	}
}
