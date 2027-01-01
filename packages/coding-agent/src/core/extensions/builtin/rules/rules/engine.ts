import { realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { ToolResultEvent } from "../../../types.ts";

import {
	clearSession,
	createSessionState,
	isDynamicInjected as isDynamicInjectedInState,
	isStaticInjected as isStaticInjectedInState,
	markDynamicInjected as markDynamicInjectedInState,
	markStaticInjected as markStaticInjectedInState,
} from "./cache.ts";
import {
	DEFAULT_MAX_RESULT_CHARS,
	DEFAULT_MAX_RULE_CHARS,
	PROJECT_SINGLE_FILES,
	SOURCE_PRIORITY,
} from "./constants.ts";
import { createRuleDiscoveryCache, type RuleDiscoveryCache } from "./finder.ts";
import { formatDynamicBlock, formatStaticBlock } from "./formatter.ts";
import { hashContent, matchRule } from "./matcher.ts";
import { sortCandidates } from "./ordering.ts";
import { parseRule } from "./parser.ts";
import { widenToRepositoryRoot } from "./project-root.ts";
import { contextFileOwner } from "../../../../context-files.ts";
import { defaultInstructionScope, type InstructionScope } from "../../../../instruction-scope.ts";
import { readOwnedTextFile } from "../../../../owned-text-file.ts";
import type { LoadedRule, MatchReason, PiRulesConfig, RuleCandidate, RuleDiagnostic, SessionState } from "./types.ts";

interface LoadedRuleContent {
	frontmatter: LoadedRule["frontmatter"];
	body: string;
	contentHash: string;
	diagnostic?: string;
}

/** What was read in one load, by `contentKey`; null for a file that was left out. */
type RuleContents = Map<string, LoadedRuleContent | null>;
type CandidateDiscoveryCache = Map<string, RuleCandidate[]>;
type DynamicMatchCache = Map<string, MatchReason | null>;

const MAX_DYNAMIC_MATCH_CACHE_ENTRIES = 4096;

export interface EngineDeps {
	findCandidates: (options: {
		projectRoot: string | null;
		targetFile: string | null;
		homeDir?: string;
		disabledSources?: ReadonlySet<string>;
		skipUserHome?: boolean;
		cache?: RuleDiscoveryCache;
	}) => RuleCandidate[];
	/** Reads a rule of the user's own; project rules are read only where they belong (`readOwnedTextFile`). */
	readFile: (path: string) => string | null;
	findProjectRoot: (startPath: string, options?: { scope?: InstructionScope }) => string | null;
	extractToolPaths: (event: ToolResultEvent, cwd: string) => string[];
	matchRule?: typeof matchRule;
	/**
	 * Returns a stable identifier for a rule file. Default uses `statSync` mtime/ctime/size.
	 * Tests may inject a content-based fingerprint when fixtures use synthetic paths.
	 */
	fileFingerprint?: (filePath: string) => string;
}

export interface DynamicTargetFingerprint {
	targetPath: string;
	cacheKey: string;
	fingerprint: string;
}

export interface Engine {
	state: SessionState;
	config: PiRulesConfig;
	loadStaticRules(cwd: string): { rules: LoadedRule[]; diagnostics: RuleDiagnostic[] };
	loadDynamicRules(
		cwd: string,
		targetPaths: ReadonlyArray<string>,
	): { rules: LoadedRule[]; diagnostics: RuleDiagnostic[] };
	formatStatic(rules: ReadonlyArray<LoadedRule>): string;
	formatDynamic(rules: ReadonlyArray<LoadedRule>, target: string): string;
	resetSession(cwd?: string): void;
	isStaticInjected(rule: LoadedRule): boolean;
	isDynamicInjected(scopeKey: string, rule: LoadedRule): boolean;
	markStaticInjected(rule: LoadedRule): boolean;
	markDynamicInjected(scopeKey: string, rule: LoadedRule): boolean;
	/**
	 * Computes a fingerprint for each unique target derived from its discovered
	 * candidates plus their on-disk fingerprints. Pure - does not mutate state.
	 */
	fingerprintDynamicTargets(cwd: string, targetPaths: ReadonlyArray<string>): DynamicTargetFingerprint[];
	/**
	 * Returns true when the fingerprint for a target already matches the value
	 * stored on `state.dynamicTargetFingerprints`. The hook layer skips
	 * `loadDynamicRules` entirely when every target is current.
	 */
	isDynamicTargetFingerprintCurrent(target: DynamicTargetFingerprint): boolean;
	/**
	 * Commits the supplied fingerprints to `state.dynamicTargetFingerprints`.
	 * Always pass every fingerprint observed during a hook invocation so the
	 * map mirrors the latest discovery.
	 */
	commitDynamicTargetFingerprints(fingerprints: ReadonlyArray<DynamicTargetFingerprint>): void;
}

const ROOT_SINGLE_FILE_SOURCES = new Set(PROJECT_SINGLE_FILES.filter((source) => !source.includes("/")));

export function defaultConfig(): PiRulesConfig {
	return {
		disabled: false,
		mode: "both",
		maxRuleChars: DEFAULT_MAX_RULE_CHARS,
		maxResultChars: DEFAULT_MAX_RESULT_CHARS,
		enabledSources: "auto",
	};
}

export function createEngine(config: PiRulesConfig, deps: EngineDeps): Engine {
	const state = createSessionState();
	const dynamicMatchCache: DynamicMatchCache = new Map();
	// omo#15455: every project-root walk and every discovery honour the session's instruction scope.
	const findProjectRoot = (startPath: string): string | null =>
		config.instructionScope === undefined
			? deps.findProjectRoot(startPath)
			: deps.findProjectRoot(startPath, { scope: config.instructionScope });
	const widen = (projectRoot: string | null): string | null =>
		widenToRepositoryRoot(projectRoot, config.instructionScope);
	const instructionScope = (): InstructionScope => config.instructionScope ?? defaultInstructionScope();
	const userHomeOption = (): { skipUserHome?: true } =>
		config.instructionScope?.agentDirOnly === true ? { skipUserHome: true } : {};

	function loadStaticRules(cwd: string): { rules: LoadedRule[]; diagnostics: RuleDiagnostic[] } {
		state.cwd = cwd;
		if (config.disabled || config.mode === "off" || config.mode === "dynamic") {
			return emptyLoadResult(state);
		}

		const projectRoot = findProjectRoot(cwd);
		const disabledSources = disabledSourcesFor(config);
		const candidates = deps.findCandidates({
			projectRoot,
			targetFile: null,
			...(disabledSources === undefined ? {} : { disabledSources }),
			...userHomeOption(),
		});
		const result = loadStaticCandidates(candidates, deps, instructionScope());
		storeLastLoad(state, result.rules, result.diagnostics);
		return result;
	}

	function loadDynamicRules(
		cwd: string,
		targetPaths: ReadonlyArray<string>,
	): { rules: LoadedRule[]; diagnostics: RuleDiagnostic[] } {
		state.cwd = cwd;
		if (config.disabled || config.mode === "off" || config.mode === "static" || targetPaths.length === 0) {
			return emptyLoadResult(state);
		}

		const targetFiles = uniqueStrings(targetPaths);
		const shouldCacheLookups = targetFiles.length > 1;
		const rules: LoadedRule[] = [];
		const diagnostics: RuleDiagnostic[] = [];
		const seenRules = new Set<string>();
		const contents: RuleContents = new Map();
		const scope = instructionScope();
		const disabledSources = disabledSourcesFor(config);
		const discoveryCache = shouldCacheLookups ? createRuleDiscoveryCache() : undefined;
		const candidateDiscoveryCache: CandidateDiscoveryCache = new Map();
		const projectRootCache = new Map<string, string | null>();
		const rootSingleFileSelections = new Set<string>();
		for (const targetFile of targetFiles) {
			// Cargo/pnpm workspaces nest project markers (e.g. a per-member Cargo.toml), so the
			// marker-based root would stop the walk below workspace-level rule directories.
			// Widen to the enclosing git repository root so rules at repository and workspace
			// level participate; scopeRelative keeps globs keyed to the rule file's scope.
			// Canonicalize so macOS /var vs /private/var (and other symlink roots) still sit
			// inside the realpathed project root used by findProjectRoot.
			const discoveryTarget = canonicalizePath(targetFile);
			const projectRoot = widen(
				shouldCacheLookups
					? findProjectRootCached(projectRootCache, discoveryTarget, findProjectRoot)
					: findProjectRoot(discoveryTarget),
			);
			const findOptions: Parameters<EngineDeps["findCandidates"]>[0] = {
				projectRoot,
				targetFile: discoveryTarget,
				...(discoveryCache === undefined ? {} : { cache: discoveryCache }),
				...(disabledSources === undefined ? {} : { disabledSources }),
				...userHomeOption(),
			};
			const candidates = shouldCacheLookups
				? findSortedCandidatesCached(candidateDiscoveryCache, deps.findCandidates, findOptions)
				: sortCandidates(deps.findCandidates(findOptions));

			for (const candidate of candidates) {
				const rootSingleFileSelectionKey = rootSingleFileSelectionKeyFor(candidate, projectRoot);
				if (rootSingleFileSelectionKey !== null && rootSingleFileSelections.has(rootSingleFileSelectionKey)) {
					continue;
				}

				const loadedRule = loadCandidate(candidate, deps, diagnostics, scope, contents);
				if (loadedRule === null) {
					continue;
				}

				const matchReason = matchDynamicRuleCached(
					dynamicMatchCache,
					projectRoot,
					discoveryTarget,
					candidate,
					loadedRule,
					deps.matchRule ?? matchRule,
				);

				if (matchReason === null) {
					continue;
				}

				if (rootSingleFileSelectionKey !== null) {
					rootSingleFileSelections.add(rootSingleFileSelectionKey);
				}

				const dedupKey = ruleDedupKey(loadedRule);
				if (seenRules.has(dedupKey)) {
					continue;
				}

				seenRules.add(dedupKey);
				rules.push({ ...loadedRule, matchReason });
			}
		}

		const sortedRules = sortCandidates(rules);
		const problems = withoutLoadedGlobals(diagnostics, contents);
		storeLastLoad(state, sortedRules, problems);
		return { rules: sortedRules, diagnostics: problems };
	}

	function fingerprintDynamicTargets(cwd: string, targetPaths: ReadonlyArray<string>): DynamicTargetFingerprint[] {
		state.cwd = cwd;
		if (config.disabled || config.mode === "off" || config.mode === "static" || targetPaths.length === 0) {
			return [];
		}

		const fingerprintFn = deps.fileFingerprint ?? fileStatFingerprint;
		const disabledSources = disabledSourcesFor(config);
		const discoveryCache = createRuleDiscoveryCache();
		const cwdProjectRoot = findProjectRoot(cwd);
		const fingerprints: DynamicTargetFingerprint[] = [];

		for (const targetFile of uniqueStrings(targetPaths)) {
			const discoveryTarget = canonicalizePath(targetFile);
			const projectRoot = widen(
				cwdProjectRoot !== null && isSameOrChildPath(discoveryTarget, cwdProjectRoot)
					? cwdProjectRoot
					: findProjectRoot(discoveryTarget),
			);
			const findOptions: Parameters<EngineDeps["findCandidates"]>[0] = {
				projectRoot,
				targetFile: discoveryTarget,
				cache: discoveryCache,
				...(disabledSources === undefined ? {} : { disabledSources }),
				...userHomeOption(),
			};
			const candidates = sortCandidates(deps.findCandidates(findOptions));
			const cacheKey = dynamicTargetCacheKey(targetFile);
			fingerprints.push({
				targetPath: targetFile,
				cacheKey,
				fingerprint: computeDynamicTargetFingerprint(targetFile, projectRoot, candidates, config, fingerprintFn),
			});
		}

		return fingerprints;
	}

	function commitDynamicTargetFingerprints(fingerprints: ReadonlyArray<DynamicTargetFingerprint>): void {
		for (const target of fingerprints) {
			state.dynamicTargetFingerprints.set(target.cacheKey, target.fingerprint);
		}
	}

	function isDynamicTargetFingerprintCurrent(target: DynamicTargetFingerprint): boolean {
		return state.dynamicTargetFingerprints.get(target.cacheKey) === target.fingerprint;
	}

	return {
		state,
		config,
		loadStaticRules,
		loadDynamicRules,
		formatStatic: (rules) =>
			formatStaticBlock(rules, { maxRuleChars: config.maxRuleChars, maxResultChars: config.maxResultChars }),
		formatDynamic: (rules, target) =>
			formatDynamicBlock(rules, target, {
				maxRuleChars: config.maxRuleChars,
				maxResultChars: config.maxResultChars,
			}),
		resetSession: (cwd) => {
			clearSession(state);
			dynamicMatchCache.clear();
			if (cwd !== undefined) {
				state.cwd = cwd;
			}
		},
		isStaticInjected: (rule) => isStaticInjectedInState(state, rule),
		isDynamicInjected: (scopeKey, rule) => isDynamicInjectedInState(state, scopeKey, rule),
		markStaticInjected: (rule) => markStaticInjectedInState(state, rule),
		markDynamicInjected: (scopeKey, rule) => markDynamicInjectedInState(state, scopeKey, rule),
		fingerprintDynamicTargets,
		isDynamicTargetFingerprintCurrent,
		commitDynamicTargetFingerprints,
	};
}

function isSameOrChildPath(childPath: string, parentPath: string): boolean {
	const childRelativePath = relative(parentPath, resolve(childPath));
	return childRelativePath === "" || (!childRelativePath.startsWith("..") && !isAbsolute(childRelativePath));
}

function matchDynamicRuleCached(
	cache: DynamicMatchCache,
	projectRoot: string | null,
	targetFile: string,
	candidate: RuleCandidate,
	loadedRule: LoadedRule,
	matchRuleImpl: typeof matchRule,
): MatchReason | null {
	const cacheKey = dynamicMatchCacheKey(projectRoot, targetFile, candidate, loadedRule.contentHash);
	if (cache.has(cacheKey)) {
		const cachedReason = cache.get(cacheKey) ?? null;
		cache.delete(cacheKey);
		cache.set(cacheKey, cachedReason);
		return cachedReason;
	}

	const matchResult = matchRuleImpl({
		frontmatter: loadedRule.frontmatter,
		isSingleFile: candidate.isSingleFile,
		pathBases: pathBasesForTarget(projectRoot, targetFile, candidate),
	});
	const reason = matchResult.matched ? matchResult.reason : null;
	setDynamicMatchCacheEntry(cache, cacheKey, reason);
	return reason;
}

function setDynamicMatchCacheEntry(cache: DynamicMatchCache, cacheKey: string, reason: MatchReason | null): void {
	if (cache.size >= MAX_DYNAMIC_MATCH_CACHE_ENTRIES) {
		const oldestCacheKey = cache.keys().next().value;
		if (oldestCacheKey !== undefined) {
			cache.delete(oldestCacheKey);
		}
	}
	cache.set(cacheKey, reason);
}

function dynamicMatchCacheKey(
	projectRoot: string | null,
	targetFile: string,
	candidate: RuleCandidate,
	contentHash: string,
): string {
	return [
		projectRoot ?? "",
		toPosixPath(resolve(targetFile)),
		candidate.realPath,
		candidate.relativePath,
		candidate.source,
		candidate.isGlobal ? "global" : "project",
		candidate.isSingleFile ? "single" : "multi",
		String(candidate.distance),
		contentHash,
	].join("\0");
}

function loadStaticCandidates(candidates: ReadonlyArray<RuleCandidate>, deps: EngineDeps, scope: InstructionScope) {
	const contents: RuleContents = new Map();
	const rules: LoadedRule[] = [];
	const diagnostics: RuleDiagnostic[] = [];
	let rootSingleFileSelected = false;

	for (const candidate of sortCandidates(candidates)) {
		if (isDedupedRootSingleFile(candidate, rootSingleFileSelected)) {
			continue;
		}

		const loadedRule = loadCandidate(candidate, deps, diagnostics, scope, contents);
		if (loadedRule === null) {
			continue;
		}

		const matchReason = staticMatchReason(loadedRule);
		if (matchReason === null) {
			continue;
		}

		if (isRootSingleFile(candidate)) {
			rootSingleFileSelected = true;
		}

		rules.push({ ...loadedRule, matchReason });
	}

	return { rules: sortCandidates(rules), diagnostics: withoutLoadedGlobals(diagnostics, contents) };
}

function loadCandidate(
	candidate: RuleCandidate,
	deps: EngineDeps,
	diagnostics: RuleDiagnostic[],
	scope: InstructionScope,
	contents: RuleContents,
): (LoadedRule & { matchReason: MatchReason }) | null {
	const { overriddenBy } = candidate;
	if (overriddenBy !== undefined && contents.get(contentKey(false, overriddenBy)) !== null) return null;

	const key = contentKey(candidate.isGlobal, candidate.path);
	let content = contents.get(key);
	if (content === undefined) {
		const read = readRule(candidate, deps, scope);
		content = typeof read === "string" ? ruleContent(read) : null;
		if (typeof read !== "string") diagnostics.push(read);
		contents.set(key, content);
	}
	return content === null ? null : loadedRuleFromContent(candidate, content, diagnostics);
}

/** A global rule may be a link to anywhere, so its answer never stands for a project rule at the same path. */
function contentKey(isGlobal: boolean, path: string): string {
	return `${isGlobal ? "global" : "project"}\0${path}`;
}

function readRule(candidate: RuleCandidate, deps: EngineDeps, scope: InstructionScope): string | RuleDiagnostic {
	const { directory, path } = candidate;
	if (directory !== undefined) {
		const file = readOwnedTextFile(path, contextFileOwner(directory, scope));
		if (file.kind === "text") return file.text;
		if (file.kind === "refused") {
			return {
				severity: "warning",
				category: "context-refused",
				source: path,
				message: `Rule file was not loaded: ${file.reason}.`,
			};
		}
	}
	const text = candidate.isGlobal ? deps.readFile(path) : null;
	return text ?? { severity: "warning", source: path, message: "Unable to read rule file" };
}

function ruleContent(text: string): LoadedRuleContent {
	const parsed = parseRule(text);
	const content: LoadedRuleContent = {
		frontmatter: parsed.frontmatter,
		body: parsed.body,
		contentHash: hashContent(text),
	};
	if (parsed.diagnostic !== undefined) content.diagnostic = parsed.diagnostic;
	return content;
}

/** Below a home directory that is the project root, a global rule is found twice; loaded as global, it is not missing. */
function withoutLoadedGlobals(diagnostics: RuleDiagnostic[], contents: RuleContents): RuleDiagnostic[] {
	return diagnostics.filter(
		({ category, source }) => category === undefined || !contents.get(contentKey(true, source)),
	);
}

function loadedRuleFromContent(
	candidate: RuleCandidate,
	content: LoadedRuleContent,
	diagnostics: RuleDiagnostic[],
): LoadedRule & { matchReason: MatchReason } {
	if (content.diagnostic !== undefined) {
		diagnostics.push({ severity: "warning", source: candidate.path, message: content.diagnostic });
	}

	return {
		...candidate,
		frontmatter: content.frontmatter,
		body: content.body,
		contentHash: content.contentHash,
		matchReason: { kind: "no-match" },
	};
}

function ruleDedupKey(rule: LoadedRule): string {
	return `${rule.realPath}::${rule.contentHash}`;
}

function findSortedCandidatesCached(
	cache: CandidateDiscoveryCache,
	findCandidates: EngineDeps["findCandidates"],
	options: Parameters<EngineDeps["findCandidates"]>[0],
): RuleCandidate[] {
	const cacheKey = candidateDiscoveryCacheKey(options);
	const cached = cache.get(cacheKey);
	if (cached !== undefined) {
		return cached;
	}

	const candidates = sortCandidates(findCandidates(options));
	cache.set(cacheKey, candidates);
	return candidates;
}

function candidateDiscoveryCacheKey(options: Parameters<EngineDeps["findCandidates"]>[0]): string {
	return [
		options.projectRoot ?? "",
		options.targetFile === null ? "" : dirname(resolve(options.targetFile)),
		...[...(options.disabledSources ?? [])].sort(),
		options.skipUserHome === true ? "skip-user-home" : "",
	].join("\0");
}

function findProjectRootCached(
	cache: Map<string, string | null>,
	targetFile: string,
	findProjectRoot: EngineDeps["findProjectRoot"],
): string | null {
	const cacheKey = dirname(resolve(targetFile));
	if (cache.has(cacheKey)) {
		return cache.get(cacheKey) ?? null;
	}

	const projectRoot = findProjectRoot(targetFile);
	cache.set(cacheKey, projectRoot);
	return projectRoot;
}

function staticMatchReason(rule: LoadedRule): MatchReason | null {
	if (rule.frontmatter.alwaysApply === true) {
		return "alwaysApply";
	}

	if (rule.isSingleFile) {
		return "single-file";
	}

	return null;
}

function disabledSourcesFor(config: PiRulesConfig): ReadonlySet<string> | undefined {
	if (config.enabledSources === "auto") {
		return undefined;
	}

	const enabledSources = new Set(config.enabledSources);
	return new Set([...SOURCE_PRIORITY.keys()].filter((source) => !enabledSources.has(source)));
}

function isDedupedRootSingleFile(candidate: RuleCandidate, rootSingleFileSelected: boolean): boolean {
	return rootSingleFileSelected && isRootSingleFile(candidate);
}

function isRootSingleFile(candidate: RuleCandidate): boolean {
	return (
		candidate.isSingleFile &&
		ROOT_SINGLE_FILE_SOURCES.has(candidate.source) &&
		candidate.relativePath === candidate.source
	);
}

function rootSingleFileSelectionKeyFor(candidate: RuleCandidate, projectRoot: string | null): string | null {
	return projectRoot !== null && isRootSingleFile(candidate) ? projectRoot : null;
}

function pathBasesForTarget(
	projectRoot: string | null,
	targetFile: string,
	candidate: RuleCandidate,
): { projectRelative: string; scopeRelative?: string; basename: string } {
	const targetBasename = basename(targetFile);
	if (projectRoot === null) {
		return { projectRelative: targetBasename, basename: targetBasename };
	}

	const projectRelative = toPosixPath(relative(projectRoot, targetFile));
	const scopeDirectory = scopeDirectoryForCandidate(projectRoot, candidate);
	if (scopeDirectory === null) {
		return { projectRelative, basename: targetBasename };
	}

	return {
		projectRelative,
		scopeRelative: toPosixPath(relative(scopeDirectory, targetFile)),
		basename: targetBasename,
	};
}

function scopeDirectoryForCandidate(projectRoot: string, candidate: RuleCandidate): string | null {
	if (candidate.isGlobal) {
		return null;
	}

	if (candidate.isSingleFile) {
		return dirname(candidate.path);
	}

	const sourceIndex = candidate.relativePath.indexOf(candidate.source);
	if (sourceIndex === -1) {
		return projectRoot;
	}

	const scopeRelativeDirectory = candidate.relativePath.slice(0, sourceIndex).replace(/\/$/, "");
	return scopeRelativeDirectory.length === 0 ? projectRoot : join(projectRoot, scopeRelativeDirectory);
}

function toPosixPath(path: string): string {
	return path.replaceAll("\\", "/");
}

function dynamicTargetCacheKey(targetFile: string): string {
	return toPosixPath(resolve(targetFile));
}

function computeDynamicTargetFingerprint(
	targetFile: string,
	projectRoot: string | null,
	candidates: ReadonlyArray<RuleCandidate>,
	config: PiRulesConfig,
	fileFingerprintFn: (filePath: string) => string,
): string {
	const candidateFingerprint = candidates
		.map((candidate) => fingerprintCandidate(candidate, fileFingerprintFn))
		.join("\u0001");
	return hashContent(
		[
			"v1",
			config.enabledSources === "auto" ? "auto" : config.enabledSources.join(","),
			projectRoot ?? "",
			dynamicTargetCacheKey(targetFile),
			candidateFingerprint,
		].join("\u0000"),
	);
}

function fingerprintCandidate(candidate: RuleCandidate, fileFingerprintFn: (filePath: string) => string): string {
	return [
		candidate.realPath,
		candidate.relativePath,
		candidate.source,
		candidate.isGlobal ? "global" : "project",
		candidate.isSingleFile ? "single" : "multi",
		String(candidate.distance),
		fileFingerprintFn(candidate.path),
	].join("\u0000");
}

function fileStatFingerprint(filePath: string): string {
	try {
		const stats = statSync(filePath, { bigint: true });
		return `${stats.mtimeNs}:${stats.ctimeNs}:${stats.size}`;
	} catch {
		return "missing";
	}
}

function uniqueStrings(values: ReadonlyArray<string>): string[] {
	return [...new Set(values)];
}

function canonicalizePath(path: string): string {
	try {
		return realpathSync.native(path);
	} catch {
		return resolve(path);
	}
}

function storeLastLoad(
	state: SessionState,
	rules: ReadonlyArray<LoadedRule>,
	diagnostics: ReadonlyArray<RuleDiagnostic>,
): void {
	state.loadedRules.length = 0;
	state.loadedRules.push(...rules);
	state.diagnostics.length = 0;
	state.diagnostics.push(...diagnostics);
}

function emptyLoadResult(state: SessionState): { rules: LoadedRule[]; diagnostics: RuleDiagnostic[] } {
	storeLastLoad(state, [], []);
	return { rules: [], diagnostics: [] };
}
