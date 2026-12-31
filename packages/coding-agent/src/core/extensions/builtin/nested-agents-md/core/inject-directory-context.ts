import { dirname } from "node:path";
import { contextFileOwner } from "../../../../context-files.ts";
import { defaultInstructionScope, type InstructionScope } from "../../../../instruction-scope.ts";
import { readOwnedTextFile } from "../../../../owned-text-file.ts";
import { resolveAndContain } from "./containment.ts";
import { InjectionFileReadError } from "./errors.ts";
import { findAgentsMdUp } from "./find-agents-md-up.ts";
import { formatDirectoryContext } from "./format.ts";
import type { InjectionCache } from "./injection-cache.ts";
import { truncateBytes } from "./truncate.ts";
import {
	DEFAULT_FILE_NAMES,
	DEFAULT_MAX_BYTES_PER_FILE,
	DEFAULT_MAX_BYTES_PER_READ,
	type InjectedFileInfo,
	type InjectionConfig,
	type InjectionFileError,
	type InjectionResult,
} from "./types.ts";

export interface InjectDirectoryContextInput {
	filePath: string;
	rootDir: string;
	cache: InjectionCache;
	sessionKey: string;
	config?: Partial<InjectionConfig>;
	scope?: InstructionScope;
}

const EMPTY_RESULT: InjectionResult = Object.freeze({
	injectedText: "",
	injectedFiles: [],
	errors: [],
} satisfies InjectionResult);

export async function injectDirectoryContext(input: InjectDirectoryContextInput): Promise<InjectionResult> {
	const config = resolveConfig(input.config);

	const contained = await resolveAndContain({
		filePath: input.filePath,
		rootDir: input.rootDir,
	});
	if (!contained) return cloneEmpty();

	const candidates = await findAgentsMdUp({
		startDir: dirname(contained.canonicalPath),
		rootDir: contained.canonicalRoot,
		fileNames: config.fileNames,
		...(input.scope === undefined ? {} : { scope: input.scope }),
	});

	const injectedFiles: InjectedFileInfo[] = [];
	const errors: InjectionFileError[] = [];
	let injectedText = "";
	let bytesBudget = config.maxBytesPerRead;

	for (const agentsPath of candidates) {
		const agentsDir = dirname(agentsPath);
		if (input.cache.hasInjected(input.sessionKey, agentsDir)) continue;
		if (bytesBudget <= 0) break;

		const file = readOwnedTextFile(agentsPath, contextFileOwner(agentsDir, input.scope ?? defaultInstructionScope()));
		if (file.kind !== "text") {
			if (file.kind === "refused") {
				errors.push({ path: agentsPath, error: new InjectionFileReadError(agentsPath, file.reason) });
			}
			continue;
		}

		const perFileCap = Math.min(config.maxBytesPerFile, bytesBudget);
		const truncated = truncateBytes(file.text, perFileCap);

		injectedFiles.push({
			absolutePath: agentsPath,
			directory: agentsDir,
			truncated: truncated.truncated,
			originalBytes: truncated.originalBytes,
			injectedBytes: truncated.resultBytes,
		});

		injectedText += formatDirectoryContext({
			absolutePath: agentsPath,
			content: truncated.result,
			truncated: truncated.truncated,
		});

		input.cache.markInjected(input.sessionKey, agentsDir);
		bytesBudget -= truncated.resultBytes;
	}

	return { injectedText, injectedFiles, errors };
}

function resolveConfig(partial: Partial<InjectionConfig> | undefined): InjectionConfig {
	return {
		fileNames: partial?.fileNames ?? DEFAULT_FILE_NAMES,
		maxBytesPerFile: partial?.maxBytesPerFile ?? DEFAULT_MAX_BYTES_PER_FILE,
		maxBytesPerRead: partial?.maxBytesPerRead ?? DEFAULT_MAX_BYTES_PER_READ,
	};
}

function cloneEmpty(): InjectionResult {
	return { injectedText: EMPTY_RESULT.injectedText, injectedFiles: [], errors: [] };
}
