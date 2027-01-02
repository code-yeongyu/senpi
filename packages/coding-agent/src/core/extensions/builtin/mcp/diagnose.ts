import { execFile } from "node:child_process";
import { redactResolvedReferenceValues } from "../../../config-reference-redaction.ts";
import type { McpServerConfig } from "./config-schema.ts";
import { ConnectError } from "./errors.ts";
import type { McpLogger } from "./log.ts";
import { redactMcpLogText } from "./log.ts";
import { reapProcessTree } from "./process-tree.ts";
import { loadMcpSdkStdioTransport } from "./sdk.lazy.ts";
import { trackWindowsServer } from "./windows-server-job.ts";
import { type McpAsyncErrorSink, safeOn, safeTimer } from "./wrap.ts";

const MCP_STDIO_DIAGNOSTIC_TIMEOUT_MS = 5000;
const MCP_STDIO_DIAGNOSTIC_MAX_BYTES = 2048;

export interface McpStdioDiagnosticOptions {
	readonly config: McpServerConfig;
	readonly env?: Record<string, string | undefined>;
	readonly logger: McpLogger;
}

export interface McpConnectFailureDiagnosticOptions extends McpStdioDiagnosticOptions {
	readonly serverName: string;
	readonly cause: Error;
}

/**
 * The diagnostic rerun of one connection. A rerun starts the server once more, so failures that repeat across automatic
 * reconnects share the first result, however each of them is worded: one crash is a timeout or a closed connection,
 * depending on how fast the machine is.
 */
export interface McpDiagnosticReruns {
	result?: Promise<string | null>;
}

interface ExecResult {
	readonly error: Error | null;
	readonly stdout: string;
	readonly stderr: string;
	readonly timedOut: boolean;
}

export async function diagnoseMcpConnectFailure(
	options: McpConnectFailureDiagnosticOptions,
	reruns: McpDiagnosticReruns,
): Promise<ConnectError> {
	const diagnostic = await maybeDiagnoseStdioFailure(options, reruns);
	return connectErrorFromDiagnostic(options, diagnostic);
}

export function diagnoseCapturedMcpConnectFailure(options: McpConnectFailureDiagnosticOptions): ConnectError | null {
	if (options.config.type !== "stdio") return null;
	const diagnostic = extractCapturedStderr(options.logger);
	if (diagnostic.length === 0) return null;
	return connectErrorFromDiagnostic(options, boundDiagnostic(diagnostic));
}

function connectErrorFromDiagnostic(
	options: McpConnectFailureDiagnosticOptions,
	diagnostic: string | null,
): ConnectError {
	const message =
		diagnostic === null || diagnostic.length === 0
			? `MCP server ${options.serverName} failed during connect: ${options.cause.message}`
			: `MCP server ${options.serverName} failed during connect: ${options.cause.message}\n${diagnostic}`;
	return new ConnectError(redactResolvedReferenceValues(message), {
		cause: options.cause,
		phase: "connect",
		retriable: true,
		serverName: options.serverName,
	});
}

async function maybeDiagnoseStdioFailure(
	options: McpConnectFailureDiagnosticOptions,
	reruns: McpDiagnosticReruns,
): Promise<string | null> {
	if (options.config.type !== "stdio") return null;
	const captured = extractCapturedStderr(options.logger);
	if (captured.length > 0) return boundDiagnostic(captured);
	const command = options.config.command;
	if (command === undefined || command.trim().length === 0) return null;
	reruns.result ??= rerunForDiagnostic(command, options);
	return reruns.result;
}

async function rerunForDiagnostic(command: string, options: McpStdioDiagnosticOptions): Promise<string | null> {
	const env = await buildDiagnosticEnv(options);
	const result = await execFileForDiagnostics(command, options.config.args, {
		cwd: options.config.cwd,
		env,
		logger: options.logger,
	});
	if (isNodeErrorCode(result.error, "ENOENT")) return commandNotFoundDiagnostic(command, env, options);
	const lines = meaningfulLines(`${result.stderr}\n${result.stdout}`);
	if (lines.length > 0) return boundDiagnostic(lines);
	if (result.timedOut) return `diagnostic rerun timed out after ${MCP_STDIO_DIAGNOSTIC_TIMEOUT_MS}ms`;
	return null;
}

function extractCapturedStderr(logger: McpLogger): string[] {
	const messages: string[] = [];
	for (const line of logger.getRingBuffer()) {
		const parsed = parseLogLine(line);
		if (parsed?.channel === "stderr" && typeof parsed.message === "string") {
			messages.push(parsed.message);
		}
	}
	return meaningfulLines(messages.join("\n"));
}

function parseLogLine(line: string): { channel?: unknown; message?: unknown } | null {
	try {
		const parsed: unknown = JSON.parse(line);
		if (typeof parsed === "object" && parsed !== null) return parsed as { channel?: unknown; message?: unknown };
	} catch {
		return null;
	}
	return null;
}

function meaningfulLines(text: string): string[] {
	return text
		.split(/\r?\n/)
		.map((line) => redactMcpLogText(line.trim()))
		.filter((line) => line.length > 0);
}

function boundDiagnostic(lines: readonly string[]): string {
	let output = "";
	for (const line of lines) {
		const next = output.length === 0 ? line : `${output}\n${line}`;
		if (Buffer.byteLength(next, "utf8") > MCP_STDIO_DIAGNOSTIC_MAX_BYTES) break;
		output = next;
	}
	return output || lines[0]?.slice(0, MCP_STDIO_DIAGNOSTIC_MAX_BYTES) || "";
}

/**
 * Runs the server command once for its message. A rerun that is cut short ends as a whole tree: killing only a
 * launcher (`npx`, `op run`) would leave the server it started running with nobody to stop it.
 */
function execFileForDiagnostics(
	command: string,
	args: readonly string[] | undefined,
	options: { cwd?: string; env: Record<string, string>; logger: McpLogger },
): Promise<ExecResult> {
	return new Promise((resolve) => {
		const sink: McpAsyncErrorSink = { logger: options.logger };
		let timedOut = false;
		let outputBytes = 0;
		let stopping: Promise<void> | undefined;
		const child = execFile(
			command,
			args ?? [],
			{
				cwd: options.cwd,
				env: options.env,
				// Bounded by `stop` below; execFile's own limits signal only the root.
				maxBuffer: Number.POSITIVE_INFINITY,
				// senpi#3965: an MCP server command can be a console-subsystem
				// exe on Windows; never flash its own console window.
				windowsHide: true,
			},
			(error, stdout, stderr) => {
				clearTimeout(timeout);
				// A launcher that ended by itself leaves what it started, and Windows keeps no group to find it by.
				if (process.platform === "win32") stop();
				void Promise.resolve(stopping).then(() => resolve({ error, stdout, stderr, timedOut }));
			},
		);
		if (process.platform === "win32" && child.pid !== undefined) trackWindowsServer(child.pid, options.logger);
		const stop = (): void => {
			if (stopping !== undefined || child.pid === undefined) return;
			clearTimeout(timeout);
			// What the tree prints from here on is not the server's message. The pipes stay open until the tree is gone:
			// a launcher that dies on a closed pipe before its children are listed orphans them.
			child.stdout?.pause();
			child.stderr?.pause();
			stopping = reapProcessTree(child.pid, { termWaitMs: 200, killWaitMs: 200, logger: options.logger })
				.catch((error: unknown) => {
					options.logger.error("ending the diagnostic rerun failed", {
						error: error instanceof Error ? error.message : String(error),
					});
				})
				.finally(() => {
					child.stdout?.destroy();
					child.stderr?.destroy();
				});
		};
		const timeout = safeTimer(
			"diagnose.rerunTimeout",
			MCP_STDIO_DIAGNOSTIC_TIMEOUT_MS,
			() => {
				timedOut = true;
				stop();
			},
			sink,
		);
		const countOutput = (chunk: unknown): void => {
			outputBytes += Buffer.byteLength(chunk as string | Buffer);
			if (outputBytes > MCP_STDIO_DIAGNOSTIC_MAX_BYTES * 4) stop();
		};
		for (const stream of [child.stdout, child.stderr]) {
			if (stream !== null) safeOn(stream, "data", "diagnose.rerunOutput", countOutput, sink);
		}
	});
}

async function buildDiagnosticEnv(options: McpStdioDiagnosticOptions): Promise<Record<string, string>> {
	const { getDefaultEnvironment } = await loadMcpSdkStdioTransport();
	return {
		...getDefaultEnvironment(),
		...definedEnv(options.env),
		...(options.config.env ?? {}),
	};
}

function commandNotFoundDiagnostic(
	command: string,
	env: Record<string, string>,
	options: McpStdioDiagnosticOptions,
): string {
	const cwd = options.config.cwd ?? process.cwd();
	const path = env.PATH ?? "";
	return [
		`command not found: ${redactMcpLogText(command)}`,
		`cwd: ${redactMcpLogText(cwd)}`,
		`PATH: ${redactMcpLogText(path)}`,
		"Install the command, add it to PATH, or configure an absolute command path in mcp.json.",
	].join("\n");
}

function definedEnv(env: Record<string, string | undefined> | undefined): Record<string, string> {
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env ?? {})) {
		if (value !== undefined) result[key] = value;
	}
	return result;
}

function isNodeErrorCode(error: Error | null, code: string): boolean {
	return error !== null && getProperty(error, "code") === code;
}

function getProperty(value: object, key: string): unknown {
	return (value as Record<string, unknown>)[key];
}
