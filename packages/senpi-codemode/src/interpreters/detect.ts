import { platform as currentPlatform } from "node:os";
import type { CodemodeSettings } from "../config/settings.ts";
import {
	createInterpreterProbeCache,
	defaultInterpreterProbeCache,
	type InterpreterProbeCache,
	type ProbeRunOutcome,
} from "./probe-cache.ts";
import { resolveCommandPath as defaultResolveCommandPath, type ResolveCommandPath } from "./resolve-command.ts";
import {
	defaultExecFileProbe,
	type ExecFileProbe,
	minimumPython,
	configuredPythonAdvice,
	detectedPythonAdvice,
	pythonEndOfLifeNotice,
	runVersionProbe,
} from "./version-probe.ts";

export { type CachedInterpreterProbe, createInterpreterProbeCache, type InterpreterProbeCache } from "./probe-cache.ts";
export type { ExecFileProbe, ExecFileProbeOptions } from "./version-probe.ts";

export type CodemodeLanguage = "py" | "js" | "rb" | "jl";

export interface InterpreterDetected {
	readonly ok: true;
	readonly path: string;
	readonly version: string;
	readonly resolvedPath?: string;
	/** One line for the user, e.g. that this Python no longer gets upstream updates (senpi#9929). */
	readonly notice?: string;
}

export interface InterpreterUnavailable {
	readonly ok: false;
	readonly reason?: string;
}

export type InterpreterDetection = InterpreterDetected | InterpreterUnavailable;

export interface CreateInterpreterDetectorOptions {
	readonly platform?: NodeJS.Platform;
	readonly execFile?: ExecFileProbe;
	readonly nodeVersion?: string;
	readonly resolveCommandPath?: ResolveCommandPath;
	readonly sharedCache?: InterpreterProbeCache;
}

export interface InterpreterDetector {
	detect(language: CodemodeLanguage): Promise<InterpreterDetection>;
	detectExplicit(path: string): Promise<InterpreterDetection>;
	peek?(language: CodemodeLanguage): InterpreterDetection;
	peekExplicit?(path: string): InterpreterDetection;
}

export interface LanguageAvailability {
	readonly enabled: boolean;
	readonly detected: InterpreterDetection;
}

export type InterpreterAvailability = {
	readonly [Language in CodemodeLanguage]: LanguageAvailability;
};

const unavailable: InterpreterUnavailable = { ok: false };

export function createInterpreterDetector(options: CreateInterpreterDetectorOptions = {}): InterpreterDetector {
	const customExec = options.execFile !== undefined;
	const probe = options.execFile ?? defaultExecFileProbe;
	const hostPlatform = options.platform ?? currentPlatform();
	const nodeVersion = options.nodeVersion ?? process.versions.node;
	const resolveCommand = options.resolveCommandPath ?? defaultResolveCommandPath;
	const sharedCache =
		options.sharedCache ?? (customExec ? createInterpreterProbeCache() : defaultInterpreterProbeCache);
	const cache = new Map<CodemodeLanguage, Promise<InterpreterDetection>>();

	return {
		detect(language) {
			const cached = cache.get(language);
			if (cached !== undefined) return cached;
			const evict = () => {
				if (cache.get(language) === pending) cache.delete(language);
			};
			const pending = detectUncached(
				language,
				hostPlatform,
				probe,
				nodeVersion,
				resolveCommand,
				sharedCache,
				customExec,
			).then(
				(result) => {
					if (!result.ok) evict();
					return result;
				},
				(error) => {
					evict();
					throw error;
				},
			);
			cache.set(language, pending);
			return pending;
		},
		detectExplicit: (path) => probeExplicit(path, probe, resolveCommand, sharedCache),
		peek: (language) => peekLanguage(language, hostPlatform, nodeVersion, resolveCommand, sharedCache),
		peekExplicit: (path) => peekExplicitPath(path, resolveCommand, sharedCache),
	};
}

export function peekInterpreterAvailability(
	settings: CodemodeSettings,
	detector: InterpreterDetector,
): InterpreterAvailability {
	const peekLang = (language: CodemodeLanguage, enabled: boolean): LanguageAvailability => {
		if (!enabled) return { enabled: false, detected: unavailable };
		if (language === "py" && settings.languages.pyInterpreter !== undefined) {
			const path = settings.languages.pyInterpreter;
			return {
				enabled: true,
				detected: detector.peekExplicit
					? detector.peekExplicit(path)
					: { ok: true, path, version: "", resolvedPath: path },
			};
		}
		return {
			enabled: true,
			detected: detector.peek
				? detector.peek(language)
				: language === "js"
					? { ok: true, path: "node", version: process.versions.node }
					: unavailable,
		};
	};
	return {
		py: peekLang("py", settings.languages.py),
		js: peekLang("js", settings.languages.js),
		rb: peekLang("rb", settings.languages.rb),
		jl: peekLang("jl", settings.languages.jl),
	};
}

export async function getInterpreterAvailability(
	settings: CodemodeSettings,
	detector: InterpreterDetector,
): Promise<InterpreterAvailability> {
	const availabilityFor = async (language: CodemodeLanguage, enabled: boolean): Promise<LanguageAvailability> => ({
		enabled,
		detected: enabled ? await detector.detect(language) : unavailable,
	});
	const configured = settings.languages.pyInterpreter;
	const py =
		configured !== undefined && settings.languages.py
			? { enabled: true, detected: await detector.detectExplicit(configured) }
			: await availabilityFor("py", settings.languages.py);
	return {
		py,
		js: await availabilityFor("js", settings.languages.js),
		rb: await availabilityFor("rb", settings.languages.rb),
		jl: await availabilityFor("jl", settings.languages.jl),
	};
}

function peekLanguage(
	language: CodemodeLanguage,
	hostPlatform: NodeJS.Platform,
	nodeVersion: string,
	resolveCommand: ResolveCommandPath,
	sharedCache: InterpreterProbeCache,
): InterpreterDetection {
	if (language === "js") return { ok: true, path: "node", version: nodeVersion };
	for (const candidate of candidatesFor(language, hostPlatform)) {
		const { command, args } = candidateInvocation(candidate);
		const resolvedPath = resolveCommand(command);
		if (resolvedPath === undefined) continue;
		const cached = sharedCache.peek(resolvedPath, args)?.version ?? "";
		// An end-of-life Python stays unsettled so the first cell runs the full detection that looks for a newer one.
		const settled = language !== "py" || pythonEndOfLifeNotice(candidate, cached, detectedPythonAdvice) === undefined;
		return { ok: true, path: candidate, version: settled ? cached : "", resolvedPath };
	}
	return unavailable;
}

function peekExplicitPath(
	path: string,
	resolveCommand: ResolveCommandPath,
	sharedCache: InterpreterProbeCache,
): InterpreterDetection {
	const resolvedPath = resolveCommand(path);
	if (resolvedPath === undefined) return explicitUnavailable(path, "could not run (executable not found)");
	return { ok: true, path, version: sharedCache.peek(resolvedPath, [])?.version ?? "", resolvedPath };
}

function explicitUnavailable(path: string, detail: string): InterpreterUnavailable {
	return { ok: false, reason: `languages.pyInterpreter "${path}" ${detail}; Python is unavailable in this session` };
}

async function probeExplicit(
	path: string,
	probe: ExecFileProbe,
	resolveCommand: ResolveCommandPath,
	sharedCache: InterpreterProbeCache,
): Promise<InterpreterDetection> {
	const resolvedPath = resolveCommand(path);
	const run = (): Promise<ProbeRunOutcome> => runVersionProbe("python", path, [], probe);
	const outcome = resolvedPath === undefined ? await run() : await sharedCache.getOrProbe(resolvedPath, [], run);
	if (!outcome.ok) return explicitUnavailable(path, outcome.detail);
	const notice = pythonEndOfLifeNotice(`languages.pyInterpreter "${path}"`, outcome.version, configuredPythonAdvice);
	return { ok: true, path, version: outcome.version, resolvedPath: path, ...(notice === undefined ? {} : { notice }) };
}

async function detectUncached(
	language: CodemodeLanguage,
	hostPlatform: NodeJS.Platform,
	probe: ExecFileProbe,
	nodeVersion: string,
	resolveCommand: ResolveCommandPath,
	sharedCache: InterpreterProbeCache,
	customExec: boolean,
): Promise<InterpreterDetection> {
	if (language === "js") return { ok: true, path: "node", version: nodeVersion };
	let timeout: string | undefined;
	let tooOld: string | undefined;
	let endOfLife: InterpreterDetected | undefined;
	for (const candidate of candidatesFor(language, hostPlatform)) {
		const { command, args } = candidateInvocation(candidate);
		const resolvedPath = resolveCommand(command);
		if (resolvedPath === undefined && !customExec) continue;
		const run = (): Promise<ProbeRunOutcome> => runVersionProbe(probeLabels[language], command, args, probe);
		const outcome = resolvedPath === undefined ? await run() : await sharedCache.getOrProbe(resolvedPath, args, run);
		if (outcome.ok) {
			const detected: InterpreterDetected = {
				ok: true,
				path: candidate,
				version: outcome.version,
				...(resolvedPath === undefined ? {} : { resolvedPath }),
			};
			const notice =
				language === "py" ? pythonEndOfLifeNotice(candidate, outcome.version, detectedPythonAdvice) : undefined;
			if (notice === undefined) return detected;
			// Keep looking for a newer Python (e.g. one installed only as python3.12); fall back to this one.
			endOfLife ??= { ...detected, notice };
			continue;
		}
		if (outcome.timedOut === true) timeout ??= outcome.detail;
		if (outcome.belowMinimum === true) {
			tooOld ??= `${candidate} ${outcome.detail}; install a newer Python or set languages.pyInterpreter`;
		}
	}
	// An interpreter that exists but timed out twice, or is too old (#8868), is not "no interpreter" (#16652).
	if (endOfLife !== undefined) return endOfLife;
	const reason = timeout ?? tooOld;
	return reason === undefined ? unavailable : { ok: false, reason };
}

// A missing name costs only a PATH lookup; numbered names are probed only when python3 and python are missing, too
// old, or end of life, so a newer Python installed only as python3.12 and so on is found (senpi#9929).
// Raise this cap as new Python releases appear; a Python only installed as python3.21+ is not found until then.
const newestNumberedPythonMinor = 20;

const probeLabels = { py: "python", rb: "ruby", jl: "julia" } as const;

function candidatesFor(language: CodemodeLanguage, hostPlatform: NodeJS.Platform): readonly string[] {
	if (language === "py") {
		if (hostPlatform === "win32") return ["python", "py -3", "python3"];
		const numbered: string[] = [];
		for (let minor = newestNumberedPythonMinor; minor >= minimumPython[1]; minor -= 1)
			numbered.push(`python3.${minor}`);
		return ["python3", "python", ...numbered];
	}
	if (language === "rb") return ["ruby"];
	return language === "jl" ? ["julia"] : [];
}

function candidateInvocation(candidate: string): { readonly command: string; readonly args: readonly string[] } {
	const [command, ...args] = candidate.split(" ");
	return { command: command ?? candidate, args };
}
