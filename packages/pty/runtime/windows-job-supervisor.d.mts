export declare const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: number;
export declare const JOB_OBJECT_BASIC_PROCESS_ID_LIST_CLASS: number;
export declare const PROCESS_QUERY_LIMITED_INFORMATION: number;
export declare const CREATE_UNICODE_ENVIRONMENT: number;
export declare const CREATE_NO_WINDOW: number;
export declare const STARTF_USESTDHANDLES: number;
export declare const STARTUPINFOW_BYTES: number;
export declare const PROCESS_INFORMATION_BYTES: number;
export declare const EXTENDED_LIMIT_INFORMATION_BYTES: number;
export declare const LIMIT_FLAGS_OFFSET: number;

export type WindowsJobEvent =
	| { readonly event: "started"; readonly pid: number }
	| { readonly event: "exit"; readonly code: number }
	| { readonly event: "emptied" }
	| {
			readonly event: "error";
			readonly message: string;
			readonly stage: "supervisor" | "shell" | "launched";
			/** Node's name for why the program could not start, `ENOENT` for example, when there is one. */
			readonly errno?: string;
	  };

export declare function quoteWindowsArgument(argument: string): string;
export declare function windowsCommandLine(argv: readonly string[]): string;
export declare function isWindowsBatchFile(filename: string): boolean;
export interface WindowsCommandResolutionOptions {
	readonly command: string;
	readonly cwd: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly fallbackEnv?: Readonly<Record<string, string | undefined>>;
	readonly isFile: (path: string) => boolean;
}
export declare function resolveWindowsCommand(options: WindowsCommandResolutionOptions): string | undefined;
export declare function windowsEnvironmentBlock(env: Readonly<Record<string, string | undefined>>): Uint8Array;
export declare function utf16z(text: string): Uint8Array;
export interface DecodedWindowsJobStart {
	readonly command: string;
	readonly args: string[];
	readonly cwd: string;
	readonly env: Record<string, string>;
	readonly parentPid: number;
	readonly pipe: string;
}
export declare function decodeWindowsJobStart(body: Uint8Array | string): DecodedWindowsJobStart;
export declare function encodeWindowsJobEvent(event: unknown): Buffer;
export declare function isConsoleHost(imageName: string | null | undefined): boolean;
export declare function remainingProgramPids(
	pids: readonly number[],
	imageOf: (pid: number) => string | null,
	selfPid: number,
): number[];
export declare class WindowsJobEventReader {
	push(chunk: Buffer | string): WindowsJobEvent[];
}
