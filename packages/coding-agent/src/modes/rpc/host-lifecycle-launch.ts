/**
 * WHAT the lifecycle supervisor is launched with and WHAT it launches: its hidden argv route, the
 * argv it parses, and the host child it spawns. Split out of `host-lifecycle.ts`, which keeps the
 * supervisor's orchestration; every name stays re-exported there for existing importers.
 */
import childProcess, { type ChildProcess } from "node:child_process";
import { spawnWithPrivateFds } from "../../private-fd-spawn.ts";
import { startInOwnFolder } from "../../start-folder.ts";
import { Socket } from "node:net";
import { extname } from "node:path";
import { isBunBinary } from "../../config.ts";
import { ISOLATED_CHILD_ENV, runtimeExecArgv } from "../../utils/runtime-exec-argv.ts";
import type { HostChildRuntime } from "./host-child-runtime.ts";
import { resolveCliMainPath } from "./host-cli-entry.ts";
import { HOST_DAEMON_DIR_ENV } from "./host-daemon-paths.ts";
import { HOST_INSTANCE_ID_ENV, HOST_STARTUP_EVENTS_ENV, INTERNAL_KEY_FD_ENV } from "./host-identity-env.ts";
import { hostChildStartupHandOff } from "./host-startup-beacon.ts";
import { assertHostKeySlot, HOST_CHILD_KEY_FD, hostChildStdio } from "./host-lifecycle-startup.ts";
import { releaseStartupFillers } from "../../private-fd-startup-fillers.ts";
import {
	HOST_CLEANUP_PATHS_ENV,
	HOST_PUBLIC_SOCKET_ENV,
	HOST_SCRATCH_DIR_ENV,
	HOST_WATCH_FD_ENV,
	HOST_WATCH_LIFETIME_FIFO_ENV,
	HOST_WATCH_PPID_ENV,
	HOST_WATCH_PSTART_ENV,
	HOST_WATCH_PSTART_TICKS_ENV,
} from "./host-watchdog.ts";
import { parseSocketIdentity, type SocketFileIdentity } from "./socket-ownership.ts";
import { SOCKET_SECRET_FILE_ENV } from "./socket-transport.ts";

export interface SupervisorLaunch {
	readonly presenterBootstrapFd?: number;
	readonly socket: string;
	readonly hostArgs: readonly string[];
	/** Optional runtime command used by rebranded/bundled callers. */
	readonly childCommand?: string;
	readonly childArgs?: readonly string[];
	/** Explicit ownership directory for callers whose environment is not yet branded. */
	readonly agentDir?: string;
	/** Inherited caller-lifetime pipe, distinct from the supervisor-to-host watchdog pipe. */
	readonly ownerFd?: number;
	/**
	 * Where this supervisor BINDS, when it is a successor generation: `<socket>.next-<gen>`.
	 * It renames that entry over `socket` once its host answers - and never binds the live
	 * public path, which belongs to the generation currently serving it.
	 */
	readonly bindSocket?: string;
	/**
	 * The public socket entry this generation is allowed to replace (`<dev>:<ino>`). The rename
	 * happens only while the path still refers to it: a socket that changed underneath belongs to
	 * somebody else now, and replacing it would unlink an endpoint this process cannot prove it owns.
	 */
	readonly replaceIdentity?: SocketFileIdentity;
	/**
	 * The predecessor generation whose owner token the adoption must find (senpi#4602): passed only for a predecessor
	 * that advertises the endpoint owner fence. Without it the adoption checks the entry identity alone, as before.
	 */
	readonly replaceOwner?: string;
}

export { resolveCliMainPath } from "./host-cli-entry.ts";

/** Hidden internal launch route: wire-invisible, never advertised by the public CLI surface. */
export const INTERNAL_SUPERVISOR_FLAG = "--internal-rpc-host-supervisor";

/**
 * The supervisor argv that starts nothing: the program prints the engine it runs, `{ text, ordinal }`, as one JSON line
 * on stdout and exits. A handoff asks the exact launch it is about to spawn (senpi#7044), so the engine a host judges is
 * the successor binary's own, not the requester's build. A binary from before this flag finds no `--socket` and exits 2,
 * which leaves its engine unknown, and an unknown engine is refused like an older one.
 */
export const REPORT_ENGINE_FLAG = "--report-engine";

/**
 * Answers a report-only argv (`REPORT_ENGINE_FLAG` alone) and exits once it is written; false for any other argv. The
 * build identity is loaded only here (rpc `AGENTS.md`), keeping it out of the supervisor's startup graph.
 */
export function reportEngineAndExit(argv: readonly string[]): boolean {
	if (argv.length !== 1 || argv[0] !== REPORT_ENGINE_FLAG) return false;
	void import("../../core/engine-build-identity.ts").then(
		({ engineBuildIdentity }) => {
			const { text, ordinal } = engineBuildIdentity();
			process.stdout.write(`${JSON.stringify({ text, ordinal })}\n`, () => process.exit(0));
		},
		(cause: unknown) => {
			process.stderr.write(`cannot report the engine: ${cause instanceof Error ? cause.message : String(cause)}\n`);
			process.exit(1);
		},
	);
	return true;
}

/**
 * Engine-global flags a rebranded wrapper may legitimately prepend when it
 * re-dispatches this binary. `packages/omo-native` injects `--extension <dir>`
 * for every non-early command, which pushed the sentinel off argv[0].
 */
const INJECTABLE_PREFIX_FLAGS = new Set(["--extension"]);

/**
 * Returns the internal supervisor payload when argv selects that route.
 *
 * The route dispatches when the sentinel is argv[0] OR is preceded only by
 * known injectable prefix flags and their values - the one perturbation
 * wrappers legitimately perform. Everything else disqualifies it: a positional
 * operand, `--`, or an unknown flag before the sentinel all return undefined,
 * so a user-supplied value that happens to equal the sentinel can never reach
 * the supervisor.
 *
 * The skipped prefix is deliberately NOT forwarded to the host: a wrapper
 * re-injects its own prefix on every re-entry, so the host child receives it
 * from the wrapper rather than twice from here.
 */
export function findInternalSupervisorArgs(argv: readonly string[]): readonly string[] | undefined {
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === INTERNAL_SUPERVISOR_FLAG) return argv.slice(index + 1);
		// A prefix flag only counts when its value is actually present.
		if (!INJECTABLE_PREFIX_FLAGS.has(arg) || index + 1 >= argv.length) return undefined;
		index++;
	}
	return undefined;
}

/** `--socket <path>` selects the public socket; every other argument is forwarded to the host CLI. */
export function parseSupervisorArgs(argv: readonly string[]): SupervisorLaunch | undefined {
	const hostArgs: string[] = [];
	let socket: string | undefined;
	let childCommand: string | undefined;
	let childArgs: readonly string[] | undefined;
	let agentDir: string | undefined;
	let ownerFd: number | undefined;
	let presenterBootstrapFd: number | undefined;
	let bindSocket: string | undefined;
	let replaceIdentity: SocketFileIdentity | undefined;
	let replaceOwner: string | undefined;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--mcp-presenter-fd" && argv[index + 1] === "4") {
			presenterBootstrapFd = 4;
			index++;
			continue;
		}
		if (arg === "--owner-fd" && index + 1 < argv.length) {
			ownerFd = Number(argv[++index]);
			if (!Number.isSafeInteger(ownerFd) || ownerFd < 3) return undefined;
			continue;
		}
		if (arg === "--socket" && index + 1 < argv.length) {
			socket = argv[++index];
			continue;
		}
		if (arg === "--child-command" && index + 1 < argv.length) {
			childCommand = argv[++index];
			continue;
		}
		if (arg === "--child-args" && index + 1 < argv.length) {
			try {
				const parsed: unknown = JSON.parse(argv[++index]);
				if (Array.isArray(parsed) && parsed.every((value) => typeof value === "string")) childArgs = parsed;
			} catch {
				return undefined;
			}
			continue;
		}
		if (arg === "--agent-dir" && index + 1 < argv.length) {
			agentDir = argv[++index];
			continue;
		}
		if (arg === "--bind" && index + 1 < argv.length) {
			bindSocket = argv[++index];
			continue;
		}
		if (arg === "--replace" && index + 1 < argv.length) {
			replaceIdentity = parseSocketIdentity(argv[++index]);
			continue;
		}
		if (arg === "--replace-owner" && index + 1 < argv.length) {
			replaceOwner = argv[++index];
			continue;
		}
		hostArgs.push(arg);
	}
	return socket === undefined
		? undefined
		: ownerFd === presenterBootstrapFd && ownerFd !== undefined
			? undefined
			: {
					socket,
					hostArgs,
					childCommand,
					childArgs,
					agentDir,
					ownerFd,
					bindSocket,
					replaceIdentity,
					replaceOwner,
					presenterBootstrapFd,
				};
}

export const OWNER_WATCH_FD = 3;
// Strongly retain the write end until that supervisor exits, but never keep the caller alive.
const ownerPipes = new Set<Socket>();

export function keepOwnerPipe(child: ChildProcess): void {
	const pipe = child.stdio[OWNER_WATCH_FD];
	if (!(pipe instanceof Socket)) throw new Error("RPC owner pipe was not inherited");
	ownerPipes.add(pipe);
	pipe.on("error", () => {});
	pipe.unref();
	child.once("exit", () => {
		ownerPipes.delete(pipe);
		pipe.destroy();
	});
}

/**
 * Resolves the host child spawn. Explicit child commands (desktop launchers)
 * are forwarded untouched. The default re-enters the committed CLI entry
 * through the runtime, except in compiled standalone binaries, which always
 * boot their embedded entrypoint and would parse a script path as CLI
 * arguments - there the executable itself is the CLI, so the mode flags are
 * passed directly. With `bunPath` the entry runs on that Bun at once instead of handing itself over, without this
 * runtime's own flags, which are not Bun's (senpi#9422). Exported for tests.
 */
export function resolveHostChildLaunch(
	launch: SupervisorLaunch,
	internalSocket: string,
	compiled: boolean = isBunBinary,
	bunPath?: string,
): { command: string; args: string[] } {
	if (launch.childCommand) {
		return {
			command: launch.childCommand,
			args: [...(launch.childArgs ?? []), "--listen", `unix://${internalSocket}`],
		};
	}
	return {
		command: bunPath ?? process.execPath,
		args: [
			...(compiled ? [] : [...(bunPath === undefined ? runtimeExecArgv() : []), resolveCliMainPath()]),
			"--mode",
			"rpc",
			"--multi-session",
			"--listen",
			`unix://${internalSocket}`,
			...launch.hostArgs,
		],
	};
}

function isWindowsBatchCommand(command: string): boolean {
	const trimmed = command.trimEnd().replace(/\.+$/, "");
	const extension = extname(trimmed).toLowerCase();
	return extension === ".cmd" || extension === ".bat";
}

/** Hardened Windows batch escaping (cross-spawn 7.1 style) for `cmd.exe` + `%*` forwarding. */
function escapeWindowsBatchToken(value: string, doubleEscapeMeta: boolean): string {
	if (/[\r\n]/.test(value)) {
		throw new Error("Windows batch launch arguments cannot contain line breaks");
	}
	let escaped = value
		.replace(/%/g, "%%cd:~,%")
		.replace(/(\\*)"/g, '$1$1\\"')
		.replace(/(\\*)$/, "$1$1");
	escaped = `"${escaped}"`;
	escaped = escaped.replace(/([()%!^"<>&|;,])/g, "^$1");
	if (doubleEscapeMeta) {
		escaped = escaped.replace(/([()%!^"<>&|;,])/g, "^$1");
	}
	return escaped;
}

/**
 * Windows refuses to spawn a `.cmd`/`.bat` directly. Invoke `cmd.exe /d /e:on /v:off /s /c`
 * with `windowsVerbatimArguments: true` and hardened batch escaping so trailing dots/spaces,
 * `%VAR%` expansion, delayed `!VAR!` expansion, and `%*` re-parsing cannot break out of quotes.
 * Exported for tests.
 */
export function spawnableChildLaunch(
	launch: { command: string; args: string[] },
	platform: NodeJS.Platform = process.platform,
): { command: string; args: string[]; shell: boolean; windowsVerbatimArguments?: boolean } {
	if (platform !== "win32" || !isWindowsBatchCommand(launch.command)) {
		return { ...launch, shell: false };
	}
	const cmdline = [
		escapeWindowsBatchToken(launch.command, false),
		...launch.args.map((arg) => escapeWindowsBatchToken(arg, true)),
	].join(" ");
	return {
		command: process.env.ComSpec || "cmd.exe",
		args: ["/d", "/e:on", "/v:off", "/s", "/c", `"${cmdline}"`],
		shell: false,
		windowsVerbatimArguments: true,
	};
}

/**
 * Child stdio slot carrying the supervisor-lifetime pipe. The supervisor holds
 * the write end open and never writes; the kernel closes it when the supervisor
 * dies for ANY reason (SIGKILL, OOM kill, crash), so the host sees EOF on this
 * fd and shuts itself down. Catchable-signal cleanup alone cannot do this.
 */
export const HOST_CHILD_WATCH_FD = 3;

export interface HostChildOptions {
	readonly launch: SupervisorLaunch;
	readonly internalSocket: string;
	readonly internal: { readonly dir?: string; readonly secretPath: string };
	readonly internalSecret?: Buffer;
	readonly internalKey?: Buffer;
	readonly supervisorStart?: { readonly time?: string; readonly ticks?: string };
	readonly lifetimeFifo?: string;
	readonly daemonDir: string;
	readonly instanceId: string;
	readonly cleanupPaths: readonly string[];
	readonly publicSocket: string;
	/** Give the child the startup pipe and its hand-off (a coordinated start of the engine's own host, senpi#4602). */
	readonly reportsStartup?: boolean;
	/** Set for the engine's own host child, never for an explicit child command (`loadHostChildRuntime`). */
	readonly runtime?: HostChildRuntime;
	/**
	 * The adopted engine trust generation's hand-off (`loadHostChildTrustHandOff`), empty when none was adopted. A child
	 * that arrives without it imports trust again and re-execs, closing the startup pipe (senpi#6312).
	 */
	readonly trustHandOff: {
		readonly applyTo?: (base: NodeJS.ProcessEnv, platform: NodeJS.Platform) => NodeJS.ProcessEnv;
	};
}

/**
 * The same hand-off an initial daemon or successor spawn carries (`engineTrustHandOffEnvironment`). Both modules load
 * lazily, keeping the marker writer and its zod schema out of the supervisor's startup graph
 * (`test/supervisor-import-graph.test.ts`): only a supervisor that adopted a generation loads the writer.
 */
export async function loadHostChildTrustHandOff(): Promise<HostChildOptions["trustHandOff"]> {
	const { adoptedEngineTrust } = await import("../../engine-trust/adopted.ts");
	const marker = adoptedEngineTrust();
	if (marker === undefined) return {};
	const { engineTrustHandOffEnvironment } = await import("../../engine-trust/hand-off.ts");
	return { applyTo: (base, platform) => engineTrustHandOffEnvironment(marker, platform, base) };
}

/** The runtime of the engine's own host child. An explicit child command and a compiled binary decide for themselves. */
export async function loadHostChildRuntime(
	launch: SupervisorLaunch,
	compiled: boolean = isBunBinary,
): Promise<HostChildRuntime | undefined> {
	if (launch.childCommand || compiled) return undefined;
	const { resolveHostChildRuntime } = await import("./host-child-runtime.ts");
	return resolveHostChildRuntime();
}

/**
 * The variables that bind the host child to this supervisor and its generation. The public socket is
 * passed on every platform: the child stamps it as its sessions' `host_socket`, and a host session
 * without one cannot register a control endpoint, so nothing would drain its gateway deliveries
 * (omo#12486). Exported for tests.
 */
export function hostChildEnvironment(
	options: HostChildOptions,
	startupHandOff: string | undefined,
	platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
	const { launch, internal, internalSecret } = options;
	return {
		...(options.trustHandOff.applyTo?.(process.env, platform) ?? process.env),
		...(launch.agentDir ? { SENPI_CODING_AGENT_DIR: launch.agentDir } : {}),
		...(options.runtime?.marked ? { [ISOLATED_CHILD_ENV]: "1" } : {}),
		// The child binds a PRIVATE socket, so it cannot derive this endpoint's daemon directory
		// from what it listens on: it is told, and it claims its session paths there.
		[HOST_DAEMON_DIR_ENV]: options.daemonDir,
		[HOST_INSTANCE_ID_ENV]: options.instanceId,
		[HOST_WATCH_FD_ENV]: String(HOST_CHILD_WATCH_FD),
		[HOST_WATCH_PPID_ENV]: String(process.pid),
		[HOST_WATCH_PSTART_ENV]: options.supervisorStart?.time,
		[HOST_WATCH_PSTART_TICKS_ENV]: options.supervisorStart?.ticks,
		[HOST_WATCH_LIFETIME_FIFO_ENV]: options.lifetimeFifo,
		...(internal.dir ? { [HOST_SCRATCH_DIR_ENV]: internal.dir } : {}),
		[SOCKET_SECRET_FILE_ENV]: platform === "win32" && internalSecret ? internal.secretPath : undefined,
		[INTERNAL_KEY_FD_ENV]: options.internalKey ? String(HOST_CHILD_KEY_FD) : undefined,
		[HOST_CLEANUP_PATHS_ENV]: options.cleanupPaths.join("\n"),
		[HOST_PUBLIC_SOCKET_ENV]: options.publicSocket,
		[HOST_STARTUP_EVENTS_ENV]: startupHandOff,
	};
}

/** Spawns the host child with the environment that binds it to this supervisor and its generation. */
export function spawnHostChild(options: HostChildOptions): ChildProcess {
	const { launch, internalSocket } = options;
	const childLaunch = spawnableChildLaunch(
		resolveHostChildLaunch(launch, internalSocket, isBunBinary, options.runtime?.bunPath),
	);
	// A shell wrapper cannot prove preservation of the private inherited handle.
	const bootstrap =
		launch.presenterBootstrapFd !== undefined && !childLaunch.shell && !childLaunch.windowsVerbatimArguments;
	if (bootstrap) childLaunch.args.push("--mcp-presenter-fd", "4");
	// Property access also preserves OS-level instrumentation on runtimes with captured builtin exports.
	const keyed = options.internalKey !== undefined;
	const startupStdio = hostChildStdio(bootstrap, options.reportsStartup === true, keyed);
	const childEnv = hostChildEnvironment(
		options,
		options.reportsStartup ? hostChildStartupHandOff(startupStdio.fillers) : undefined,
	);
	const start =
		launch.childCommand === undefined
			? startInOwnFolder(childLaunch.command, childLaunch.args, { env: childEnv })
			: { args: childLaunch.args, options: { env: childEnv } };
	const child = spawnWithPrivateFds(
		(command, args, options) => {
			// Checked on the final stdio, after forwarded descriptors took their slots and before any child exists.
			assertHostKeySlot(options.stdio, keyed);
			return childProcess.spawn(command, args, options);
		},
		childLaunch.command,
		start.args,
		{
			...start.options,
			// Slot 3 is the lifetime pipe: "pipe" gives the child a read end it can
			// wait on and keeps the write end owned by this process alone.
			shell: childLaunch.shell,
			windowsVerbatimArguments: childLaunch.windowsVerbatimArguments,
			stdio: startupStdio.stdio,
			// The supervisor is spawned detached, so on win32 it owns no console. A
			// console-subsystem child started from it would allocate a fresh one,
			// which Windows Terminal renders as an empty window that takes focus.
			// CREATE_NO_WINDOW gives the child a console with no window instead.
			windowsHide: true,
		},
		// The engine ends the private descriptor chain: a host it starts later never inherits them.
		{ final: true },
	);
	releaseStartupFillers(child, startupStdio.fillers);
	if (launch.presenterBootstrapFd !== undefined) {
		const fd = launch.presenterBootstrapFd;
		// The opt-in helper stays outside the supervisor's fixed startup import budget.
		void import("./mcp-presenter-bootstrap.ts")
			.then(({ presenterBootstrapStream, relayPresenterBootstrap }) => {
				const upstream = presenterBootstrapStream(fd);
				if (upstream && bootstrap) return relayPresenterBootstrap(upstream, child);
				upstream?.destroy();
				child.stdio[4]?.destroy();
			})
			.catch(() => child.stdio[4]?.destroy());
	}
	const keyPipe = child.stdio.at(HOST_CHILD_KEY_FD);
	if (options.internalKey && keyPipe && "write" in keyPipe) {
		keyPipe.on("error", () => {});
		// One write only. Keep its write end alive until this supervisor exits.
		keyPipe.write(options.internalKey);
	}
	return child;
}
