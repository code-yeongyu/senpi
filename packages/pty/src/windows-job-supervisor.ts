import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir } from "node:os";
import { delimiter, join, posix, win32 } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { windowsJobSupervisorSource } from "./windows-job-supervisor-source.ts";

export type { WindowsJobEvent } from "../runtime/windows-job-supervisor.mjs";

/**
 * How the Windows job supervisor is started (senpi#9474, #9480). A compiled Bun binary (the Windows archives and
 * omo's binary) keeps the Bun CLI behind `BUN_BE_BUN=1`; an installed Bun runs the same file directly. Node has no
 * FFI, so it finds the user's Bun; without one there is no supervisor and the pipe fallback keeps its legacy lookup.
 */
export type WindowsJobSupervisor =
	| { readonly kind: "bun"; readonly path: string }
	| { readonly kind: "bun-binary"; readonly path: string };

/** How a Windows pipe-fallback session is owned: a Job Object, or the unowned fallback with why it was used. */
export type WindowsJobOwnership = { readonly kind: "job" } | { readonly kind: "fallback"; readonly reason?: string };

const supervisorFailures = new Map<string, string>();

/** A supervisor that failed before starting a shell is not tried again in this process. */
export function rememberWindowsJobSupervisorFailure(supervisor: WindowsJobSupervisor, reason: string): void {
	supervisorFailures.set(`${supervisor.kind}:${supervisor.path}`, reason);
}

export function windowsJobSupervisorFailure(supervisor: WindowsJobSupervisor): string | undefined {
	return supervisorFailures.get(`${supervisor.kind}:${supervisor.path}`);
}

export interface WindowsJobStart {
	readonly command: string;
	readonly args: readonly string[];
	readonly cwd: string;
	readonly env: Readonly<Record<string, string>>;
	readonly parentPid: number;
	readonly pipe: string;
}

export interface WindowsJobControlChannel {
	readonly path: string;
	/** Resolves once a client proved the shared secret; the session writes the start frame and reads events on it. */
	readonly connected: Promise<Duplex>;
	close?(): void;
}
export type OpenWindowsJobControl = (pipeName: string, secret: string) => WindowsJobControlChannel;

const BUN_EXECUTABLE = "bun.exe";
const SCRIPT_NAME = "windows-job-supervisor.mjs";
/** Variables Bun and the Windows loader need; never BUN_OPTIONS, NODE_OPTIONS, BUN_BE_BUN or the user's shell env. */
const SUPERVISOR_ENV_NAMES = [
	"SystemRoot",
	"SYSTEMROOT",
	"SystemDrive",
	"windir",
	"WINDIR",
	"PATH",
	"Path",
	"PATHEXT",
	"TEMP",
	"TMP",
	"USERPROFILE",
	"HOMEDRIVE",
	"HOMEPATH",
	"LOCALAPPDATA",
	"APPDATA",
	"ComSpec",
	"COMSPEC",
	"ProgramFiles",
	"ProgramFiles(x86)",
	"ProgramData",
	"NUMBER_OF_PROCESSORS",
	"PROCESSOR_ARCHITECTURE",
	"PROCESSOR_ARCHITEW6432",
	"OS",
] as const;

function isBunCompiledBinary(importMetaUrl: string): boolean {
	return importMetaUrl.includes("$bunfs") || importMetaUrl.includes("~BUN") || importMetaUrl.includes("%7EBUN");
}

function bunOnPath(
	env: Readonly<Record<string, string | undefined>>,
	exists: (path: string) => boolean,
	home: string,
	platform: NodeJS.Platform,
): string | undefined {
	const paths = platform === "win32" ? win32 : posix;
	const candidates: string[] = [];
	if (env.BUN_INSTALL !== undefined && env.BUN_INSTALL !== "")
		candidates.push(paths.join(env.BUN_INSTALL, "bin", BUN_EXECUTABLE));
	if (home !== "") candidates.push(paths.join(home, ".bun", "bin", BUN_EXECUTABLE));
	for (const candidate of candidates) if (exists(candidate)) return candidate;
	const pathValue = env.PATH ?? env.Path ?? "";
	for (const directory of pathValue.split(platform === "win32" ? ";" : delimiter)) {
		if (directory === "") continue;
		const candidate = paths.join(directory, BUN_EXECUTABLE);
		if (exists(candidate)) return candidate;
	}
	return undefined;
}

export interface ResolveSupervisorOptions {
	readonly platform?: NodeJS.Platform;
	readonly versions?: Readonly<Record<string, string | undefined>>;
	readonly execPath?: string;
	readonly importMetaUrl?: string;
	readonly env?: Readonly<Record<string, string | undefined>>;
	readonly exists?: (path: string) => boolean;
	readonly home?: string;
}

export function resolveWindowsJobSupervisor(options: ResolveSupervisorOptions = {}): WindowsJobSupervisor | undefined {
	const platform = options.platform ?? process.platform;
	if (platform !== "win32") return undefined;
	const versions = options.versions ?? process.versions;
	const execPath = options.execPath ?? process.execPath;
	if (typeof versions.bun === "string") {
		return isBunCompiledBinary(options.importMetaUrl ?? import.meta.url)
			? { kind: "bun-binary", path: execPath }
			: { kind: "bun", path: execPath };
	}
	const env = options.env ?? process.env;
	const home = options.home ?? env.USERPROFILE ?? env.HOME ?? homedir();
	const bun = bunOnPath(env, options.exists ?? existsSync, home, platform);
	return bun === undefined ? undefined : { kind: "bun", path: bun };
}

/** The environment the supervisor process itself gets: minimal OS values plus BUN_BE_BUN for a compiled binary. */
export function supervisorEnvironment(
	supervisor: WindowsJobSupervisor,
	env: Readonly<Record<string, string | undefined>> = process.env,
	secret = "",
): Record<string, string> {
	const result: Record<string, string> = {};
	for (const name of SUPERVISOR_ENV_NAMES) {
		const value = env[name];
		if (value !== undefined) result[name] = value;
	}
	if (supervisor.kind === "bun-binary") result.BUN_BE_BUN = "1";
	if (secret !== "") result.SENPI_JOB_SECRET = secret;
	return result;
}

export interface SupervisorScriptOptions {
	readonly compiled?: boolean;
	readonly importMetaUrl?: string;
	readonly directory?: string;
}

function privateSupervisorDirectory(): string {
	const local = process.env.LOCALAPPDATA;
	return local !== undefined && local !== ""
		? join(local, "senpi", "job-supervisor")
		: join(homedir(), ".senpi", "job-supervisor");
}

function errorCode(error: unknown): unknown {
	return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

/**
 * The supervisor script on disk. An npm install runs the shipped `runtime/` file in place; a compiled binary has no
 * package files, so it writes the source embedded in its JS once to a private per-user directory (exclusive create,
 * reused for the same content). The FFI program is never placed on a command line.
 */
export function windowsJobSupervisorScriptPath(options: SupervisorScriptOptions = {}): string {
	const importMetaUrl = options.importMetaUrl ?? import.meta.url;
	const compiled = options.compiled ?? isBunCompiledBinary(importMetaUrl);
	if (!compiled) {
		const beside = fileURLToPath(new URL(`../runtime/${SCRIPT_NAME}`, import.meta.url));
		if (existsSync(beside)) return beside;
	}
	const source = windowsJobSupervisorSource();
	const hash = createHash("sha256").update(source, "utf8").digest("hex").slice(0, 16);
	const directory = options.directory ?? privateSupervisorDirectory();
	mkdirSync(directory, { recursive: true, mode: 0o700 });
	const file = join(directory, `supervisor-${hash}.mjs`);
	try {
		writeFileSync(file, source, { flag: "wx", mode: 0o600 });
		return file;
	} catch (error) {
		if (errorCode(error) !== "EEXIST") throw error;
	}
	if (readFileSync(file, "utf8") === source) return file;
	const unique = join(directory, `supervisor-${hash}-${randomBytes(6).toString("hex")}.mjs`);
	writeFileSync(unique, source, { flag: "wx", mode: 0o600 });
	return unique;
}

export function newWindowsJobToken(): string {
	return randomBytes(16).toString("hex");
}

export function windowsJobPipeName(token: string): string {
	return `\\\\.\\pipe\\senpi-job-${token}`;
}

function secretsMatch(offered: Buffer, expected: Buffer): boolean {
	if (offered.length !== expected.length) return false;
	return timingSafeEqual(offered, expected);
}

/**
 * A Windows named pipe server that only hands the supervisor connection to a client that proves the per-session
 * secret first. Local users can list pipe names and a default pipe can be opened read-only, so the start message
 * (which carries the user's environment) is never written to an unauthenticated connection.
 */
export function openWindowsJobControl(pipeName: string, secret: string): WindowsJobControlChannel {
	const expected = Buffer.from(secret, "utf8");
	const pending = new Set<Duplex>();
	let authorized: Duplex | undefined;
	let resolveConnected!: (socket: Duplex) => void;
	let rejectConnected!: (error: Error) => void;
	const connected = new Promise<Duplex>((resolve, reject) => {
		resolveConnected = resolve;
		rejectConnected = reject;
	});
	const server = createServer((socket) => {
		if (authorized !== undefined) {
			socket.destroy();
			return;
		}
		pending.add(socket);
		let buffer = "";
		const cleanup = () => {
			pending.delete(socket);
			socket.off("data", onData);
			socket.off("close", onClose);
		};
		const onClose = () => cleanup();
		const onData = (chunk: Buffer) => {
			buffer += chunk.toString("utf8");
			const newline = buffer.indexOf("\n");
			if (newline < 0) {
				if (buffer.length > 4096) {
					cleanup();
					socket.destroy();
				}
				return;
			}
			const offered = Buffer.from(buffer.slice(0, newline), "utf8");
			const rest = buffer.slice(newline + 1);
			cleanup();
			if (authorized !== undefined || !secretsMatch(offered, expected)) {
				socket.destroy();
				return;
			}
			authorized = socket;
			(socket as Duplex & { pause?: () => void }).pause?.();
			if (rest.length > 0) socket.unshift(Buffer.from(rest, "utf8"));
			resolveConnected(socket);
		};
		socket.on("data", onData);
		socket.on("close", onClose);
		socket.on("error", () => {
			cleanup();
			socket.destroy();
		});
	});
	server.once("error", (error: Error) => {
		if (authorized === undefined) rejectConnected(error);
	});
	server.unref();
	server.listen(pipeName);
	return {
		path: pipeName,
		connected,
		close() {
			server.close();
			for (const socket of pending) socket.destroy();
			pending.clear();
		},
	};
}

/** One length-prefixed JSON frame sent over the control pipe (never argv, so long commands share no argv limit). */
export function encodeWindowsJobStart(start: WindowsJobStart): Buffer {
	const body = Buffer.from(JSON.stringify(start), "utf8");
	const header = Buffer.alloc(4);
	header.writeUInt32LE(body.byteLength, 0);
	return Buffer.concat([header, body]);
}

/** The full child environment: process.env overlaid by the caller's overrides (undefined deletes), folded by Windows name case. */
export function mergeChildEnvironment(
	overrides: Readonly<Record<string, string | undefined>> = {},
	base: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
	const entries = new Map<string, readonly [string, string]>();
	for (const [name, value] of Object.entries(base))
		if (value !== undefined) entries.set(name.toUpperCase(), [name, value]);
	for (const [name, value] of Object.entries(overrides)) {
		const key = name.toUpperCase();
		if (value === undefined) entries.delete(key);
		else entries.set(key, [name, value]);
	}
	const result: Record<string, string> = {};
	for (const [name, value] of entries.values()) result[name] = value;
	return result;
}
