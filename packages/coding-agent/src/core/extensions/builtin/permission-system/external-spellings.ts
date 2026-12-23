import { UNMOUNTED_AUTOMOUNT } from "@code-yeongyu/senpi-machine-ops";
import { dirname, isAbsolute, join, parse, sep } from "node:path";
import { networkRoot } from "../../../../utils/network-root.ts";
import { realpathWithoutOpenStrictWith, realpathWithoutOpenWith } from "../../../../utils/realpath-without-open.ts";
import { canonicalPathCase, sameLexicalPath } from "./external-pattern.ts";
import { currentPathFacts, FACT_PENDING } from "./path-facts.ts";
import type { Rule } from "./types.ts";

type Decision = { readonly action: Rule["action"]; readonly rules: readonly Rule[] };

/**
 * Walk a component queue like the kernel: the position is always physical, and link targets
 * are prepended without normalizing away dots. A .. moves to the physical parent's directory.
 * Keep the absolute request, the physical prefix plus unresolved suffix at each followed link,
 * and the final physical path, with proven case forms. Never combine a relative target with
 * an unresolved lexical parent. Discovery uses only lstat/readlink; case recovery is separate.
 * A network root is decided on its text and never probed; a path the walk cannot resolve is still
 * decided by the rules, never asked ahead of them (senpi#6509). `allowsEveryPath` says the rules allow
 * whatever path they are given, so no rule decides a spelling hidden in a folder closed to this user otherwise. The one
 * check that is no rule is the exception: `decideTarget` refuses the approvals store (`protectedStorePath`) whatever the
 * rules say, and `closed` below keeps a hidden link to that file at `ask`.
 */
export function decideExternalPaths(
	target: string | readonly string[],
	aliases: readonly string[],
	decide: (spelling: string, resolved: string, canonicalCase: (value: string) => string) => Decision,
	allowsEveryPath: boolean,
): Decision {
	const facts = currentPathFacts();
	const targets = typeof target === "string" ? [target] : target;
	const resolvedPaths = new Map<string, string>();
	const cases = new Map<string, string>();
	const directories = new Map<string, string[]>();
	const canonicalCase = (value: string): string => {
		let result = cases.get(value);
		if (result === undefined) {
			result = canonicalPathCase(value, (directory) => {
				let entries = directories.get(directory);
				if (entries === undefined) {
					entries = facts.readdir(directory);
					directories.set(directory, entries);
				}
				return entries;
			});
			cases.set(value, result);
		}
		return result;
	};
	const absolute = (value: string): string => (isAbsolute(value) ? value : `${process.cwd()}${sep}${value}`);
	const resolve = (value: string): string => {
		let result = resolvedPaths.get(value);
		if (result === undefined) {
			result = realpathWithoutOpenStrictWith(absolute(value), facts.walkIo);
			resolvedPaths.set(value, result);
		}
		return result;
	};
	const spellings = new Map<string, string>();
	const add = (spelling: string, resolved: string): boolean => {
		if (!spellings.has(spelling) && spellings.size >= 16) return false;
		spellings.set(spelling, resolved);
		const canonical = canonicalCase(spelling);
		if (!spellings.has(canonical) && spellings.size >= 16) return false;
		spellings.set(canonical, resolved);
		return true;
	};
	const values = [...new Set([...targets, ...aliases])];
	const local = values.filter((value) => !networkRoot(value));
	for (const value of values) {
		if (local.includes(value)) continue;
		if (!spellings.has(value) && spellings.size >= 16) return { action: "ask", rules: [] };
		spellings.set(value, value);
	}
	let hops = 0;
	let complete = true;
	const ask: Decision = { action: "ask", rules: [] };
	// Each path that cannot be resolved is settled on its own: the rules still decide its lexical spelling
	// and the physical prefix the walk reached, so a deny on a followed link's target applies. A name too
	// long for any filesystem call reaches nothing past that prefix, so its spellings are complete; loops,
	// hop exhaustion and unavailable metadata may hide one, so there the rules can deny but never allow,
	// whatever the other paths of the request resolved to and in whatever order. Only a path behind a folder closed to
	// this user may still allow, when the rules allow every path (senpi#6825).
	const refused = (error: unknown): boolean =>
		error instanceof Error && "code" in error && (error.code === "EACCES" || error.code === "EPERM");
	// A refused lookup alone does not prove that: macOS follows a link whose mode or ACL hides its target or attributes.
	// The trailing dot makes the system walk the whole path: a file it reaches is ENOTDIR, whatever its attributes allow.
	const closed = (path: string): boolean => {
		try {
			facts.stat(`${path}${sep}.`);
			return false;
		} catch (error) {
			return refused(error);
		}
	};
	const unresolved = (value: string, error: unknown): Decision | undefined => {
		if (!(error instanceof Error && "code" in error)) throw error;
		// A fact not fetched yet is fetched off the host thread and the decision run again.
		if (error.code === FACT_PENDING) return ask;
		const spelling = absolute(value);
		if (!add(spelling, spelling)) return ask;
		const reached = realpathWithoutOpenWith(spelling, facts.walkIo);
		if (!add(reached, reached)) return ask;
		if (error.code !== "ENAMETOOLONG" && !(allowsEveryPath && refused(error) && closed(spelling))) complete = false;
		return undefined;
	};
	const resolvedTargets: string[] = [];
	const unresolvedTargets = new Set<string>();
	for (const value of targets) {
		if (!local.includes(value)) continue;
		try {
			resolvedTargets.push(resolve(value));
		} catch (error) {
			unresolvedTargets.add(value);
			const decision = unresolved(value, error);
			if (decision) return decision;
		}
	}
	for (const value of local) {
		if (unresolvedTargets.has(value)) continue;
		try {
			const resolved = resolve(value);
			// A multi-path request's aliases belong only to their own resolved target.
			if (!resolvedTargets.some((candidate) => sameLexicalPath(candidate, resolved))) continue;
			if (!add(resolved, resolved)) return { action: "ask", rules: [] };
			const spelling = absolute(value);
			if (!add(spelling, resolved)) return { action: "ask", rules: [] };
			let physical = parse(spelling).root;
			const pending = spelling.slice(physical.length).split(sep).filter(Boolean);
			while (pending.length > 0) {
				const part = pending.shift();
				if (part === undefined) break;
				if (part === ".") continue;
				if (part === "..") {
					physical = dirname(physical);
					continue;
				}
				const candidate = join(physical, part);
				let link: string;
				try {
					if (!facts.lstat(candidate).isSymbolicLink()) {
						physical = candidate;
						continue;
					}
					if (++hops > 40) return { action: "ask", rules: [] };
					// Concatenate the unresolved suffix verbatim: join would collapse S/..
					// before S was followed and could erase a genuine intermediate deny.
					const intermediate = [candidate, ...pending].join(sep);
					if (!add(intermediate, resolved)) return { action: "ask", rules: [] };
					link = facts.readlink(candidate);
				} catch (error) {
					if (
						error instanceof Error &&
						"code" in error &&
						(error.code === "ENOENT" || error.code === "ENOTDIR" || error.code === UNMOUNTED_AUTOMOUNT)
					) {
						// No links can be followed inside a missing tail; an unmounted automount names nothing here either.
						physical = join(candidate, ...pending);
						break;
					}
					throw error;
				}
				if (isAbsolute(link)) {
					physical = parse(link).root;
					pending.unshift(...link.slice(physical.length).split(sep).filter(Boolean));
				} else {
					pending.unshift(...link.split(sep).filter(Boolean));
				}
			}
			if (!add(physical, resolved)) return { action: "ask", rules: [] };
		} catch (error) {
			const decision = unresolved(value, error);
			if (decision) return decision;
		}
	}
	let action: Rule["action"] = "allow";
	const rules: Rule[] = [];
	for (const [spelling, resolved] of spellings) {
		const decision = decide(spelling, resolved, canonicalCase);
		if (decision.action === "deny" || (decision.action === "ask" && action === "allow")) action = decision.action;
		rules.push(...decision.rules);
	}
	return { action: action === "allow" && !complete ? "ask" : action, rules };
}
