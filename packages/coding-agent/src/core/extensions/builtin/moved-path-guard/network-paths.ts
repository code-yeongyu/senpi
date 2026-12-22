import { isIP } from "node:net";
import { hostname, networkInterfaces } from "node:os";
import { type HostAnswer, lookUpHosts } from "@code-yeongyu/senpi-machine-ops";
import { lookupFailure } from "./lookups.ts";
import { currentPathPlatform, type PathPlatform } from "./path-match.ts";

/**
 * The one limit for all name lookups of a call, beside the guard's own (senpi#9445): Windows needs up to 3 s to say that
 * a name is unknown, and text such as `//word/word` reads like a server.
 */
const NAMES_DEADLINE_MS = 5000;
/** How long an answer about a name counts; a computer can change its address, and a hosts file its lines. */
const ANSWER_TTL_MS = 60_000;

/** Looks names up; a host that is missing in the result did not answer in time. */
export type HostLookup = (hosts: readonly string[]) => Promise<ReadonlyMap<string, HostAnswer>>;

const lookUp: HostLookup = (hosts) => lookUpHosts(hosts, { deadlineMs: NAMES_DEADLINE_MS });

/** The certain answers: the addresses of a name, none for one that does not exist. */
const certain = new Map<string, { readonly addresses: readonly string[]; readonly until: number }>();

const plain = (address: string): string =>
	address
		.toLowerCase()
		.replace(/%.*$/, "")
		.replace(/^::ffff:(?=\d+\.)/, "")
		// Every spelling of the same IPv6 address, `0::1` for example, in its short form.
		.replace(/^.*:.*$/, (v6) => (isIP(v6) === 6 ? new URL(`http://[${v6}]`).hostname.slice(1, -1) : v6));

function areThisMachine(addresses: readonly string[]): boolean {
	const own = new Set(
		Object.values(networkInterfaces()).flatMap((all) => (all ?? []).map((one) => plain(one.address))),
	);
	return addresses
		.map(plain)
		.some((address) => own.has(address) || address.startsWith("127.") || ["0.0.0.0", "::", "::1"].includes(address));
}

/** The addresses of a host that needs no lookup: a literal one, or a name of this computer. */
function withoutLookup(host: string): readonly string[] | undefined {
	if (host === "localhost" || host === hostname().toLowerCase()) return ["127.0.0.1"];
	const literal =
		/^(.+)\.ipv6-literal\.net$/
			.exec(host)?.[1]
			?.replace(/s[^s]*$/, "")
			.replaceAll("-", ":") ?? host;
	return isIP(literal) === 0 ? undefined : [literal];
}

interface PathProblem {
	readonly path: string;
	readonly why: string;
}

/** The server of an ordinary share, or what is wrong with the path without asking who the server is. */
function serverOf(path: string): { readonly host: string } | { readonly why: string } | undefined {
	if (/^[\\/]{2}(?:\.[\\/]|\?[\\/]UNC[\\/])/i.test(path)) return { why: `${path} is a device path` };
	const [, server, share] = /^[\\/]{2}([^\\/?]+)[\\/]+([^\\/]+)/.exec(path) ?? [];
	if (server === undefined || share === undefined) return undefined;
	if (share.endsWith("$")) return { why: `${share} on ${server} is an administrative share` };
	// WebDAV spells the port and TLS into the host: `server@SSL@8443`.
	return { host: (server.split("@")[0] ?? server).toLowerCase() };
}

/**
 * Why one of `paths` must not be used, or `undefined`. A Windows network path can reach this computer's own disks past
 * the guard, which judges local paths (senpi#9445). So device paths, administrative shares of any server and hosts that
 * are this computer are refused, but only while this computer has a folder the desktop moved (`hasMovedFolder`): without
 * one there is nothing to protect, and no command is refused or waits for a name lookup. When that question has no
 * answer, the path is refused. A host is refused too when nobody can say who it is; only "does not exist"
 * passes. An ordinary share of another server passes; if that server shares a folder of this computer again, the guard
 * does not see it.
 */
export async function networkPathProblem(
	paths: readonly string[],
	hasMovedFolder: () => Promise<boolean>,
	platform: PathPlatform = currentPathPlatform(),
	hosts: HostLookup = lookUp,
): Promise<PathProblem | undefined> {
	if (platform !== "win32") return undefined;
	const servers = paths.flatMap((path) => {
		const server = serverOf(path);
		return server === undefined ? [] : [{ path, ...server }];
	});
	if (servers[0] === undefined) return undefined;
	try {
		return (await hasMovedFolder()) ? await serverProblem(servers, hosts) : undefined;
	} catch (error) {
		return { path: servers[0].path, why: lookupFailure(error) };
	}
}

/** The first of `servers` that must not be used, on a computer with a moved folder. */
async function serverProblem(
	servers: readonly (PathProblem | { readonly path: string; readonly host: string })[],
	hosts: HostLookup,
): Promise<PathProblem | undefined> {
	const pathOf = new Map<string, string>();
	for (const server of servers) {
		if ("why" in server) return server;
		if (!pathOf.has(server.host)) pathOf.set(server.host, server.path);
	}
	const addresses = new Map<string, readonly string[]>();
	for (const host of pathOf.keys()) {
		const kept = certain.get(host);
		const known = withoutLookup(host) ?? (kept && kept.until > Date.now() ? kept.addresses : undefined);
		if (known !== undefined) addresses.set(host, known);
	}
	const unknown = [...pathOf.keys()].filter((host) => !addresses.has(host));
	const answers = unknown.length === 0 ? undefined : await hosts(unknown);
	for (const [host, path] of pathOf) {
		let found = addresses.get(host);
		if (found === undefined) {
			const answer = answers?.get(host);
			if (answer === undefined)
				return {
					path,
					why: `the name of the server ${host} did not resolve within ${NAMES_DEADLINE_MS / 1000} seconds`,
				};
			if ("code" in answer && answer.code !== "ENOTFOUND")
				return { path, why: `looking up the server ${host} failed with ${answer.code}` };
			found = "code" in answer ? [] : answer.addresses;
			certain.set(host, { addresses: found, until: Date.now() + ANSWER_TTL_MS });
		}
		if (areThisMachine(found)) return { path, why: `the server ${host} is this computer; use the plain local path` };
	}
	return undefined;
}
