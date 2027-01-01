import { lstatSync } from "node:fs";
import { relative, sep } from "node:path";
import { APP_NAME, CONFIG_DIR_NAME } from "../config.ts";
import { reportExtensionFailureLine } from "./extensions/error-notice.ts";
import { resolvePath } from "../utils/paths.ts";
import { emitProjectTrustEvent } from "./extensions/runner.ts";
import type { LoadExtensionsResult, ProjectTrustContext } from "./extensions/types.ts";
import type { DefaultProjectTrust, ProjectTrustBasis } from "./settings-manager.ts";
import {
	getProjectTrustOptions,
	getSavedProjectTrust,
	getSavedProjectTrustState,
	hasTrustRequiringProjectResources,
	type ProjectTrustOption,
	type ProjectTrustStore,
} from "./trust-manager.ts";
import { listTrustGatedProjectContent } from "./trust-gated-content.ts";
import { savedProjectTrusted } from "./project-executable-settings.ts";

export type AppMode = "interactive" | "print" | "json" | "rpc";

/**
 * Whether the session was explicitly given full access: its `permission-preset` flag (CLI, or
 * `open_session.permissionPreset` through the launch profile), else the user's global setting. Such a session is never
 * asked "Trust project folder?" (sisyphuslabs/omo-desktop-app#2465), and full access covers what tools may do, never the
 * project: without the person's decision the project opens untrusted. The implicit default does not count, so a plain
 * launch keeps asking.
 */
export function isFullAccessChosen(presetFlag: boolean | string | undefined, globalPreset: unknown): boolean {
	if (typeof presetFlag === "string") return presetFlag === "full-access";
	return globalPreset === "full-access";
}

/** What an untrusted project holds back, by name, and how to load it. */
export function untrustedProjectNotice(cwd: string, agentDir: string): string {
	const root = resolvePath(cwd);
	const names = listTrustGatedProjectContent(cwd, agentDir).map((path) => relative(root, path));
	const listed = names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
	return `This project is not trusted, so ${listed} did not load, except skills that are only text. Type /trust and restart, or start with --approve.`;
}

/**
 * The trust known before any prompt, for managers built at startup: the launch flag, else the saved decision for
 * `cwd`. A folder never decided reads the global layer only until a decision exists.
 */
export function startupProjectTrusted(
	projectTrustOverride: boolean | undefined,
	cwd: string,
	agentDir: string,
): boolean {
	return projectTrustOverride ?? savedProjectTrusted(cwd, agentDir);
}

export interface ProjectTrustBasisInputs {
	readonly trusted: boolean;
	readonly nothingGated: boolean;
	readonly savedProjectTrust: boolean | null;
	/** A launch flag or an earlier answer in this process decided it. */
	readonly explicit: boolean;
}

/** "decided" when trusted; "vacuous" when nothing is gated and nothing said no; otherwise "untrusted". */
export function projectTrustBasisOf(inputs: ProjectTrustBasisInputs): ProjectTrustBasis {
	if (inputs.trusted) return "decided";
	return inputs.nothingGated && inputs.savedProjectTrust !== false && !inputs.explicit ? "vacuous" : "untrusted";
}

export interface PersonTrustAnswer {
	/** "Trust, this session only": nothing was saved. */
	readonly sessionOnly: boolean;
	/** It was given while `no_inherit` was saved for the folder, and stays so. */
	readonly overNoInherit: boolean;
}

export interface ResolveProjectTrustedOptions {
	cwd: string;
	/** The agent dir whose MCP settings decide whether a root `.mcp.json` is loaded. */
	agentDir: string;
	trustStore: ProjectTrustStore;
	trustOverride?: boolean;
	defaultProjectTrust?: DefaultProjectTrust;
	extensionsResult?: LoadExtensionsResult;
	projectTrustContext: ProjectTrustContext;
	onExtensionError?: (message: string) => void;
	/**
	 * Called when the dialog was answered with a trust that counts as the person's: a saved one, once it is saved, as for
	 * every later reader of the store; an unsaved one only from the person at the terminal, not from an RPC client.
	 */
	onPersonSessionTrust?: (answer: PersonTrustAnswer) => void;
}

function ownerNote(path: string): string {
	const uid = process.getuid?.();
	if (uid === undefined) return "";
	try {
		return lstatSync(path).uid === uid ? "" : " (owned by another user)";
	} catch {
		return "";
	}
}

/** Gated content the folder would load from outside the folder itself, such as a parent's settings file. */
function outsideContentLines(cwd: string, agentDir: string): string[] {
	const root = resolvePath(cwd);
	const inside = (path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
	return listTrustGatedProjectContent(cwd, agentDir)
		.filter((path) => !inside(path))
		.map((path) => `  ${path}${ownerNote(path)}`);
}

function formatProjectTrustPrompt(cwd: string, agentDir: string): string {
	const outside = outsideContentLines(cwd, agentDir);
	const alsoLoads = outside.length === 0 ? "" : `\n\nTrusting it also loads:\n${outside.join("\n")}`;
	return `Trust project folder?\n${cwd}\n\nThis allows ${APP_NAME} to load ${CONFIG_DIR_NAME} settings and resources, install missing project packages, and execute project extensions. This runs the project's extensions and executable settings.${alsoLoads}`;
}

async function selectProjectTrustOption(
	cwd: string,
	agentDir: string,
	ctx: ProjectTrustContext,
): Promise<ProjectTrustOption | undefined> {
	const options = getProjectTrustOptions(cwd, { includeSessionOnly: true });
	const selected = await ctx.ui.select(
		formatProjectTrustPrompt(cwd, agentDir),
		options.map((option) => option.label),
	);
	return options.find((option) => option.label === selected);
}

async function saveProjectTrustPromptResult(trustStore: ProjectTrustStore, result: ProjectTrustOption): Promise<void> {
	if (result.updates.length > 0) {
		await trustStore.setMany(result.updates);
	}
}

export async function resolveProjectTrusted(options: ResolveProjectTrustedOptions): Promise<boolean> {
	if (options.trustOverride !== undefined) {
		return options.trustOverride;
	}
	if (!hasTrustRequiringProjectResources(options.cwd, options.agentDir)) {
		return (await getSavedProjectTrust(options.trustStore, options.cwd)) === true;
	}

	if (options.extensionsResult) {
		const { result, errors } = await emitProjectTrustEvent(
			options.extensionsResult,
			{ type: "project_trust", cwd: options.cwd },
			options.projectTrustContext,
		);
		for (const error of errors) {
			options.onExtensionError?.(reportExtensionFailureLine(error));
		}
		if (result) {
			const trusted = result.trusted === "yes";
			if (result.remember === true) {
				await options.trustStore.set(options.cwd, trusted);
			}
			return trusted;
		}
	}

	const saved = await getSavedProjectTrustState(options.trustStore, options.cwd);
	if (saved === true || saved === false) {
		return saved;
	}

	switch (options.defaultProjectTrust ?? "ask") {
		case "always":
			return true;
		case "never":
			return false;
		case "ask":
			break;
	}

	if (!options.projectTrustContext.hasUI) {
		return false;
	}

	const selected = await selectProjectTrustOption(options.cwd, options.agentDir, options.projectTrustContext);
	if (selected !== undefined) {
		const terminalPerson = options.projectTrustContext.hasUI && options.projectTrustContext.mode === "tui";
		await saveProjectTrustPromptResult(options.trustStore, selected);
		const sessionOnly = selected.updates.length === 0;
		if (selected.trusted && (!sessionOnly || terminalPerson)) {
			options.onPersonSessionTrust?.({ sessionOnly, overNoInherit: sessionOnly && saved === "no_inherit" });
		}
		return selected.trusted;
	}
	return false;
}
