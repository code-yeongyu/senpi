import { constants, type Stats } from "node:fs";
import { access, type FileHandle, mkdir, readdir, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve, sep } from "node:path";
import { MachineOpError } from "../errors.ts";
import { checkPath, gated, resolveOpPath } from "../policy/gate.ts";
import type {
	EditRequest,
	EditResult,
	EntryType,
	FileOps,
	GlobRequest,
	GlobResult,
	GrepRequest,
	GrepResult,
	ListRequest,
	ListResult,
	OpContext,
	ReadRequest,
	ReadResult,
	StatRequest,
	StatResult,
	WriteRequest,
	WriteResult,
} from "../types.ts";
import { filesystemAnswer } from "./filesystem-answer.ts";
import { type FdResolver, localGlob } from "./glob.ts";
import { localGrep } from "./grep.ts";
import { checkIdentityAccess, openToolFile } from "./identity-access.ts";
import { identityWalk } from "./identity-walk.ts";
import { canonicalizeFilesystemPath } from "../policy/filesystem.ts";
import { acquireFileMutationLock } from "./mutation-queue.ts";
import { privacyProtectedDirs } from "./privacy-protected.ts";

const ACCESS_MODES = {
	read: constants.R_OK,
	write: constants.W_OK,
	readwrite: constants.R_OK | constants.W_OK,
} as const;

function entryType(info: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }): EntryType {
	if (info.isFile()) return "file";
	if (info.isDirectory()) return "directory";
	if (info.isSymbolicLink()) return "symlink";
	return "other";
}

function readLimitError(path: string, size: number, limit: number): MachineOpError {
	return new MachineOpError("limit_exceeded", `${path} is ${size} bytes, above the ${limit}-byte read limit`);
}

function nonNegativeInteger(value: number | undefined, name: string): void {
	if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
		throw new MachineOpError("invalid_argument", `${name} must be a non-negative integer`);
	}
}

/** Per-canonical-path ordering for mutations, unless the caller already holds the slot. */
async function withPathLock<T>(path: string, ctx: OpContext, fn: () => Promise<T>): Promise<T> {
	if (ctx.pathLock === "caller") return fn();
	const release = await acquireFileMutationLock(path, ctx.signal);
	try {
		return await fn();
	} finally {
		release();
	}
}

/**
 * Run `use` on `path` opened with `flags` once the identity guard authorizes the descriptor; the open is bounded by the
 * filesystem answer deadline, the use by nothing.
 */
async function withOpenFile<T>(
	path: string,
	flags: number,
	signal: AbortSignal,
	use: (handle: FileHandle) => Promise<T>,
): Promise<T> {
	const handle = await openToolFile(path, flags, signal);
	try {
		return await use(handle);
	} finally {
		await handle.close();
	}
}

function readWithinLimit(path: string, limit: number, signal: AbortSignal): Promise<Buffer> {
	return withOpenFile(path, constants.O_RDONLY, signal, async (handle) => {
		// An unbounded limit (the tool path) reads the whole file, with no extra stat.
		if (Number.isFinite(limit)) {
			const info = await handle.stat();
			if (info.size > limit) throw readLimitError(path, info.size, limit);
		}
		return handle.readFile();
	});
}

/**
 * Replace the file's contents with `bytes`, like `fs.writeFile`. The open does not truncate: the descriptor must be
 * authorized before even a destructive write, and a write whose open the filesystem answers only after the call gave up
 * must not empty the file then, so truncation waits for the handle.
 */
function writeWhole(path: string, bytes: Uint8Array, signal: AbortSignal): Promise<void> {
	return withOpenFile(path, constants.O_WRONLY | constants.O_CREAT, signal, async (handle) => {
		await handle.truncate(0);
		await handle.writeFile(bytes);
	});
}

async function readRange(path: string, req: ReadRequest, limit: number, signal: AbortSignal): Promise<ReadResult> {
	const handle = await openToolFile(path, constants.O_RDONLY, signal);
	try {
		const info: Stats = await handle.stat();
		const offset = req.offset ?? 0;
		const available = Math.max(0, info.size - offset);
		if (req.limitBytes === undefined && available > limit) throw readLimitError(path, available, limit);
		const length = Math.min(available, req.limitBytes ?? available);
		const buffer = Buffer.alloc(length);
		const { bytesRead } = await handle.read(buffer, 0, length, offset);
		return { path, bytes: buffer.subarray(0, bytesRead), size: info.size, offset };
	} finally {
		await handle.close();
	}
}

async function writeRange(path: string, req: WriteRequest, signal: AbortSignal): Promise<void> {
	const offset = req.offset as number;
	if (req.total !== undefined && req.total < offset + req.bytes.byteLength) {
		throw new MachineOpError("invalid_argument", "total must cover offset + bytes");
	}
	const handle = await openToolFile(path, constants.O_RDWR | constants.O_CREAT, signal);
	try {
		await handle.write(req.bytes, 0, req.bytes.byteLength, offset);
		if (req.total !== undefined) await handle.truncate(req.total);
	} finally {
		await handle.close();
	}
}

export function createLocalFileOps(options: { resolveFd?: FdResolver }): FileOps {
	return {
		async read(req: ReadRequest, ctx: OpContext): Promise<ReadResult> {
			const path = resolveOpPath(req.path, ctx);
			nonNegativeInteger(req.offset, "offset");
			nonNegativeInteger(req.limitBytes, "limitBytes");
			const limit = ctx.limits.readMaxBytes;
			if (req.limitBytes !== undefined && req.limitBytes > limit) {
				throw new MachineOpError(
					"limit_exceeded",
					`limitBytes ${req.limitBytes} is above the ${limit}-byte read limit`,
				);
			}
			await checkPath(path, "read", "files.read", ctx);
			return gated("files.read", req, ctx, async () => {
				if (req.offset !== undefined || req.limitBytes !== undefined)
					return readRange(path, req, limit, ctx.signal);
				const bytes = await readWithinLimit(path, limit, ctx.signal);
				return { path, bytes, size: bytes.byteLength, offset: 0 };
			});
		},

		async write(req: WriteRequest, ctx: OpContext): Promise<WriteResult> {
			const path = resolveOpPath(req.path, ctx);
			nonNegativeInteger(req.offset, "offset");
			nonNegativeInteger(req.total, "total");
			await checkPath(path, "write", "files.write", ctx);
			return withPathLock(path, ctx, () =>
				gated("files.write", req, ctx, async () => {
					if (req.createParentDirs) {
						const parent = dirname(path);
						await filesystemAnswer(mkdir(parent, { recursive: true }), parent, ctx.signal);
					}
					if (req.offset === undefined) await writeWhole(path, req.bytes, ctx.signal);
					else await writeRange(path, req, ctx.signal);
					return { path, writtenBytes: req.bytes.byteLength };
				}),
			);
		},

		async edit(req: EditRequest, ctx: OpContext): Promise<EditResult> {
			const path = resolveOpPath(req.path, ctx);
			if (req.exact.length === 0) throw new MachineOpError("invalid_pattern", "exact substring must not be empty");
			await checkPath(path, "write", "files.edit", ctx);
			return withPathLock(path, ctx, () =>
				gated("files.edit", req, ctx, async () => {
					const content = (await readWithinLimit(path, ctx.limits.readMaxBytes, ctx.signal)).toString("utf8");
					const pieces = content.split(req.exact);
					if (pieces.length === 1) throw new MachineOpError("not_found", "exact substring was not found");
					const next = pieces.join(req.replacement);
					const bytes = Buffer.from(next, "utf8");
					await writeWhole(path, bytes, ctx.signal);
					return {
						path,
						content: next,
						replacements: pieces.length - 1,
						writeResult: { path, writtenBytes: bytes.byteLength },
					};
				}),
			);
		},

		async glob(req: GlobRequest, ctx: OpContext): Promise<GlobResult> {
			let cwd = resolveOpPath(req.cwd ?? ".", ctx);
			let pattern = req.pattern;
			if (isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..")) {
				// An absolute or ".." pattern walks from where its fixed part resolves, scoped or not: from cwd, a base
				// outside it is never found and a base under it costs a walk of all of cwd. Under a scope root the
				// check below allows that base inside the root and refuses it outside.
				const split = splitGlobBase(pattern, cwd);
				if (split !== undefined) {
					cwd = split.base;
					pattern = split.rest;
				} else if (ctx.scope.root !== undefined) {
					throw new MachineOpError("policy_denied", "a glob pattern may not use '..' after a wildcard");
				}
			}
			await checkPath(cwd, "enumerate", "files.glob", ctx);
			return gated("files.glob", req, ctx, async () => {
				await checkIdentityAccess(cwd);
				const result = await localGlob(
					pattern,
					cwd,
					req.limit,
					ctx.signal,
					options.resolveFd,
					privacyProtectedDirs(),
					req.order,
				);
				for (const entry of result.entries) await checkIdentityAccess(resolve(cwd, entry.path));
				return result;
			});
		},

		async grep(req: GrepRequest, ctx: OpContext): Promise<GrepResult> {
			const path = resolveOpPath(req.path, ctx);
			await checkPath(path, "enumerate", "files.grep", ctx);
			return gated("files.grep", req, ctx, () =>
				localGrep(path, req.pattern, req.limit, ctx.limits.readMaxBytes, ctx.signal, privacyProtectedDirs()),
			);
		},

		async stat(req: StatRequest, ctx: OpContext): Promise<StatResult> {
			const path = resolveOpPath(req.path, ctx);
			await checkPath(path, "read", "files.stat", ctx);
			return gated("files.stat", req, ctx, async () => {
				await checkIdentityAccess(path);
				if (req.access !== undefined)
					await filesystemAnswer(access(path, ACCESS_MODES[req.access]), path, ctx.signal);
				const info = await filesystemAnswer(stat(path, { bigint: true }), path, ctx.signal);
				await checkIdentityAccess(path, info);
				return {
					path,
					type: entryType(info),
					size: Number(info.size),
					mtimeMs: Number(info.mtimeNs / 1_000_000n) + Number(info.mtimeNs % 1_000_000n) / 1e6,
					mode: Number(info.mode),
				};
			});
		},

		async list(req: ListRequest, ctx: OpContext): Promise<ListResult> {
			const path = resolveOpPath(req.path, ctx);
			await checkPath(path, "enumerate", "files.list", ctx);
			return gated("files.list", req, ctx, async () => {
				await checkIdentityAccess(path);
				const walk = await identityWalk(path);
				const entries = [];
				for (const entry of await filesystemAnswer(readdir(path, { withFileTypes: true }), path, ctx.signal)) {
					const file = resolve(walk.start, entry.name);
					if (walk.hidden(file) || (entry.isSymbolicLink() && walk.hidden(await canonicalizeFilesystemPath(file))))
						continue;
					await checkIdentityAccess(file);
					entries.push({ name: entry.name, type: entryType(entry) });
				}
				return { path, entries };
			});
		},
	};
}

const GLOB_SYNTAX = /[*?[\]{}]/;

/**
 * Split a glob pattern into the directory its fixed leading segments name (resolved against `cwd`) and the rest,
 * which starts at the first segment with glob syntax. A pattern with no glob syntax splits before its last segment; one
 * ending in a separator lists that directory.
 * Undefined when ".." follows a wildcard: where that lands is known only after matching.
 */
function splitGlobBase(pattern: string, cwd: string): { base: string; rest: string } | undefined {
	const segments = pattern.split(/[\\/]/);
	const firstGlob = segments.findIndex((segment) => GLOB_SYNTAX.test(segment));
	const cut = firstGlob === -1 ? segments.length - 1 : firstGlob;
	const fixed = segments.slice(0, cut);
	const rest = segments.slice(cut);
	if (rest.includes("..")) return undefined;
	// A pattern ending in a separator (`<root>/`, `../dir/`) names a directory: list its entries, as `*` would.
	if (rest.join("/") === "")
		return { base: isAbsolute(pattern) ? resolve(sep, ...fixed) : resolve(cwd, ...fixed), rest: "*" };
	const base = isAbsolute(pattern) ? resolve(sep, ...fixed) : resolve(cwd, ...fixed);
	return { base, rest: rest.join("/") };
}
