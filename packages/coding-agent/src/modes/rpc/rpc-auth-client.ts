import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { getAgentDir } from "../../config.ts";
import { ORIGIN_HOST_INSTANCE_FIELD, originHostInstance } from "./host-observe-request.ts";
import { attachJsonlLineReader, serializeJsonLine } from "./jsonl.ts";
import {
	authRecord,
	RPC_AUTH_HEX,
	RPC_HOST_OVERLOADED,
	RPC_LAUNCH_ID,
	RpcEndpointAuthError,
	rpcAuthProof,
	rpcProofMatches,
} from "./rpc-auth-proof.ts";
import { readRpcKeyRecord } from "./rpc-public-key.ts";
import {
	readSocketSecret,
	resolveSocketTransportAddress,
	SOCKET_HANDSHAKE_TIMEOUT_MS,
	socketSecretPath,
} from "./socket-transport.ts";

export interface RpcKeyOptions {
	/** Credential lookup only; never selects the session's configuration profile. */
	readonly keyRoot?: string;
	/** Generation-private routes must prove this exact launch; legacy grace is not a route credential. */
	readonly expectedLaunchId?: string;
}

/**
 * The endpoint ended the connection before it answered the handshake, and the socket raised no error that says why: an
 * endpoint that exits after reading the client's first frame, or on darwin one that exits with that frame unread
 * (Linux reports the second as `ECONNRESET`).
 */
export class RpcAuthenticationClosedError extends Error {
	constructor(path: string) {
		super(`RPC socket closed during authentication: ${path}`);
	}
}

const keyRoots = new AsyncLocalStorage<string>();
export function withRpcKeyRoot<T>(root: string, operation: () => T): T {
	return keyRoots.run(root, operation);
}

export function rpcKeyRoot(options: RpcKeyOptions = {}, defaultRoot?: string): string {
	return options.keyRoot ?? keyRoots.getStore() ?? process.env.SENPI_RPC_KEY_ROOT ?? defaultRoot ?? getAgentDir();
}

/** A fresh connection per attempt, including the single refresh after a host's auth_failed. */
export async function connectAuthenticatedRpcSocket(
	path: string,
	first: Readonly<Record<string, unknown>> = {
		type: "get_protocol_info",
		id: "rpc-auth-protocol",
		observe: true,
		[ORIGIN_HOST_INSTANCE_FIELD]: originHostInstance(),
	},
	options: RpcKeyOptions = {},
	timeoutMs = SOCKET_HANDSHAKE_TIMEOUT_MS,
): Promise<{ readonly socket: Socket; readonly protocol: Readonly<Record<string, unknown>> }> {
	const deadline = Date.now() + timeoutMs;
	for (let attempt = 0; ; attempt++) {
		const socket = createConnection(await transportAddress(path));
		// A failed attempt is destroyed below; an error its queued write reports later (Bun does, for a missing
		// socket) must not surface as an uncaught event. The listener goes once the socket is handed over.
		let earlyError: Error | undefined;
		const ignoreLateError = (error: Error) => {
			earlyError ??= error;
		};
		socket.on("error", ignoreLateError);
		let connected = false;
		socket.once("connect", () => {
			connected = true;
		});
		// Install error/close handlers before any write, including connect failures.
		try {
			const protocol = await authenticate(
				socket,
				path,
				first,
				rpcKeyRoot(options),
				Math.max(1, deadline - Date.now()),
				options.expectedLaunchId,
			);
			socket.off("error", ignoreLateError);
			return { socket, protocol };
		} catch (cause) {
			socket.destroy();
			if (attempt === 0 && cause instanceof RpcEndpointAuthError && cause.code === "auth_failed") continue;
			// An overloaded host names when to come back; a retry that still fits the caller's deadline is taken.
			const retryAfterMs = cause instanceof RpcEndpointAuthError ? cause.retryAfterMs : undefined;
			if (retryAfterMs !== undefined && Date.now() + retryAfterMs < deadline) {
				await new Promise<void>((resolve) => setTimeout(resolve, retryAfterMs));
				continue;
			}
			// The socket's own failure (ENOENT, ECONNREFUSED) is how callers tell an unreachable endpoint apart.
			const failure = !(cause instanceof RpcEndpointAuthError) && earlyError !== undefined ? earlyError : cause;
			if (failure instanceof Error) Object.assign(failure, { rpcSocketConnected: connected });
			throw failure;
		}
	}
}

/**
 * A Windows endpoint's pipe name is derived from the secret beside it: the client reads the secret to find the pipe,
 * and never writes it (senpi#7571).
 */
async function transportAddress(path: string): Promise<string> {
	if (process.platform !== "win32") return path;
	const secret = await readSocketSecret(socketSecretPath(path)).catch((error: unknown) => {
		// Only this ENOENT means the pipe address is unavailable. A later
		// connect ENOENT means we checked that address and found no pipe.
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			Object.assign(error, { rpcPipeSecretMissing: true });
		throw error;
	});
	return resolveSocketTransportAddress(path, "win32", secret);
}

async function authenticate(
	socket: Socket,
	path: string,
	first: Readonly<Record<string, unknown>>,
	root: string,
	timeoutMs: number,
	expectedLaunchId?: string,
): Promise<Readonly<Record<string, unknown>>> {
	let pending:
		| {
				readonly id: unknown;
				readonly resolve: (value: Readonly<Record<string, unknown>>) => void;
				readonly reject: (error: Error) => void;
		  }
		| undefined;
	const reject = (error: Error) => pending?.reject(error);
	// The socket's own error (ENOENT, ECONNREFUSED) is what callers classify an unreachable endpoint by; a close
	// that a runtime reports before it is answered a turn later, so the error wins when there is one.
	let socketError: Error | undefined;
	let unusable = false;
	const onClose = () => setImmediate(() => reject(socketError ?? new RpcAuthenticationClosedError(path)));
	const onError = (error: Error) => {
		socketError ??= error;
		reject(error);
	};
	socket.on("error", onError);
	socket.on("close", onClose);
	const detach = attachJsonlLineReader(
		socket,
		(line) => {
			let response: Readonly<Record<string, unknown>> | undefined;
			try {
				response = authRecord(JSON.parse(line));
			} catch {
				unusable = true;
				return;
			}
			// Matched by id alone, as the plain probe always did: a host's broadcast records never carry a request id.
			if (response === undefined || pending === undefined || response.id !== pending.id) return;
			if (response.success === true) pending?.resolve(response);
			else {
				const code = response.errorCode;
				unusable = code !== RPC_HOST_OVERLOADED;
				reject(
					code === "auth_failed" || code === "auth_required"
						? new RpcEndpointAuthError(code, `${path}; set SENPI_RPC_KEY_ROOT to the host's agent dir (${root})`)
						: code === RPC_HOST_OVERLOADED
							? new RpcEndpointAuthError(code, path, { retryAfterMs: retryAfter(response.errorData) })
							: new Error(`RPC authentication probe refused on ${path}: ${String(response.error)}`),
				);
			}
		},
		{
			maxLineLength: 1024 * 1024,
			onOversizedLine: () => {
				unusable = true;
				socket.destroy();
			},
		},
	);
	const exchange = (request: Readonly<Record<string, unknown>>) =>
		new Promise<Readonly<Record<string, unknown>>>((resolve, reject) => {
			if (socket.destroyed) {
				// Bun destroys a socket whose connect failed before it emits the error; wait a turn for it.
				setImmediate(() => reject(socketError ?? new RpcAuthenticationClosedError(path)));
				return;
			}
			pending = { id: request.id, resolve, reject };
			// net.Socket queues this write until connect, preserving the caller's own first frame.
			socket.write(serializeJsonLine(request));
		});
	const timer = setTimeout(() => {
		reject(Object.assign(new Error(`RPC authentication timed out on ${path}`), { rpcProbeTimedOut: true }));
		socket.destroy();
	}, timeoutMs);
	try {
		const nonce = randomBytes(32).toString("hex");
		const response = await exchange({ ...first, auth: { client_nonce: nonce } });
		const data = authRecord(response.data);
		if (expectedLaunchId !== undefined && authRecord(data?.auth)?.launch_id !== expectedLaunchId)
			throw new RpcEndpointAuthError("host_identity_unproven", path);
		if (data?.auth === undefined) {
			// A pipe name proves nothing about who serves it, so a Windows host must prove its launch (senpi#7571). A POSIX
			// host without the challenge predates it, and its socket sits in the owner-only agent directory.
			if (process.platform === "win32") throw new RpcEndpointAuthError("host_identity_unproven", path);
			return response;
		}
		const auth = authRecord(data.auth);
		if (
			typeof auth?.launch_id !== "string" ||
			!RPC_LAUNCH_ID.test(auth.launch_id) ||
			typeof auth.server_nonce !== "string" ||
			!RPC_AUTH_HEX.test(auth.server_nonce)
		)
			throw new RpcEndpointAuthError("host_identity_unproven", path);
		const record = await readRpcKeyRecord(root, auth.launch_id);
		if (socket.destroyed) throw new Error(`RPC authentication timed out on ${path}`);
		// A host that challenges proves itself only through its launch's key record; without one it stays unproven (omo#15197).
		if (record === undefined)
			throw new RpcEndpointAuthError(
				"host_identity_unproven",
				`${path}: no key record ${join(root, "rpc", "keys", auth.launch_id)}; set SENPI_RPC_KEY_ROOT to the host's agent dir`,
			);
		// readRpcKeyRecord validates this field at the file boundary.
		if (typeof record.key !== "string") throw new RpcEndpointAuthError("unsafe_key_record", root);
		const key = Buffer.from(record.key, "hex");
		if (!rpcProofMatches(rpcAuthProof(key, "server", auth.launch_id, nonce, auth.server_nonce), auth.server_proof))
			throw new RpcEndpointAuthError("host_identity_unproven", path);
		await exchange({
			id: "rpc-authenticate",
			type: "authenticate",
			client_proof: rpcAuthProof(key, "client", auth.launch_id, auth.server_nonce, nonce),
		});
		return response;
	} catch (error) {
		if (unusable && error instanceof Error) Object.assign(error, { rpcUnusableReply: true });
		throw error;
	} finally {
		clearTimeout(timer);
		detach();
		socket.off("error", onError);
		socket.off("close", onClose);
	}
}

function retryAfter(errorData: unknown): number | undefined {
	const value = authRecord(errorData)?.retry_after_ms;
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}
