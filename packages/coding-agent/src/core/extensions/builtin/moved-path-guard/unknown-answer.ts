/**
 * The failures that answer a lookup: the path does not exist, the process may not reach it, it cannot name a file, or it
 * is not a kind of file the guard trusts. A call cannot reach such a path either.
 */
const ANSWERING_CODES = new Set([
	"ENOENT",
	"ENOTDIR",
	"EACCES",
	"EPERM",
	"ENAMETOOLONG",
	"ELOOP",
	"ENXIO",
	"EISDIR",
	"EINVAL",
	"ERR_INVALID_ARG_VALUE",
]);

/** Whether a failed lookup leaves the answer open. Any failure not known to be an answer does (senpi#9424). */
export function leavesUnknown(error: unknown): boolean {
	const code = (error as { code?: unknown } | null)?.code;
	return typeof code !== "string" || !ANSWERING_CODES.has(code);
}
