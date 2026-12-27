/**
 * A Windows network root (`\\host\share`, `//host/share`, `\\?\UNC\host`): any probe of it opens SMB to that host
 * and can block for minutes (senpi#3404), and may send credentials to a host named only in a command's text
 * (senpi#6509), so such a path is judged by its text alone. Device paths (`\\?\C:\`, `\\.\pipe`) are local.
 */
export function networkRoot(path: string, platform: string = process.platform): boolean {
	return platform === "win32" && /^(?:\\\\\?\\UNC\\|[\\/]{2}(?![?.][\\/]))/i.test(path);
}
