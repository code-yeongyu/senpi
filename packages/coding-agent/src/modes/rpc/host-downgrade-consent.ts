/**
 * The operator's consent to a downgrade (senpi#7044): what makes `allow_downgrade` count.
 *
 * Any client of the socket can SEND `allow_downgrade: true`, so the flag alone authorizes nothing. An operator command
 * (`host handoff --allow-downgrade`, also as `--when idle`) writes one consent record into the TARGET generation's
 * directory before it asks, and presents the record's nonce with the request; the host honours `allow_downgrade` only
 * when that record is in its own generation directory, is fresh, and names the nonce presented, and it uses the record
 * up. This is the channel `host stop --drain` already asks through (`host-stop-intent.ts`): a record written beside the
 * generation by a process of the same user on the same machine. A client that only reaches the socket (a proxied or
 * relayed connection, an automatic requester of this engine) cannot write it, and no automatic requester does.
 *
 * THE BOUNDARY IS THE USER, NOT THE OPERATOR COMMAND. Any process running as this user can write the record, exactly as
 * `host handoff --allow-downgrade` does, and then present its nonce: the record proves "a local process of this user
 * asked", never "the operator typed the command". Nothing here tells those apart, and nothing can while the generation
 * directory is writable by the user (the same holds for `host stop --drain`'s request). What the host does enforce:
 * the record must be a regular file owned by this user with no group or other access (a symlink, another user's file or
 * a widened mode is refused), it must be fresh (`CONSENT_MAX_AGE_MS`), it must name the presented nonce, and it is used
 * up. So a socket-only client, another local user, or a replay of an earlier consent cannot authorize a downgrade.
 */
import { randomUUID } from "node:crypto";
import { link, lstat, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { ageOf, readJsonObject, writeJsonAtomic } from "./host-state-json.ts";

const CONSENT_FILE = "downgrade-consent.json";
/** A consent older than this belongs to an earlier command, not to the request presenting it. */
const CONSENT_MAX_AGE_MS = 120_000;

/** Records a fresh consent in `generationDir` and returns its nonce; `undefined`, said on stderr, when it cannot. */
export async function grantDowngradeConsent(generationDir: string): Promise<string | undefined> {
	const nonce = randomUUID();
	try {
		await writeJsonAtomic(join(generationDir, CONSENT_FILE), { nonce, at: new Date().toISOString() });
		return nonce;
	} catch (cause) {
		process.stderr.write(
			`senpi host: could not record the downgrade consent in ${generationDir} (${cause instanceof Error ? cause.message : String(cause)}); allow_downgrade will not be honoured\n`,
		);
		return undefined;
	}
}

/**
 * Whether `nonce` names the fresh consent in `generationDir`; a matching consent is used up.
 *
 * The record is CLAIMED before it is read: one atomic rename moves it to a name only this call knows, so of any number
 * of concurrent admits exactly one holds it and the rest find nothing (senpi#8571 review). Only a holder whose nonce
 * matches a fresh record uses it up. Any other holder puts it back with link(), which fails rather than replace a
 * consent written meanwhile, so a wrong nonce or a late request never spends the operator's consent.
 */
export async function takeDowngradeConsent(
	generationDir: string | undefined,
	nonce: unknown,
	now: number = Date.now(),
): Promise<boolean> {
	if (generationDir === undefined || typeof nonce !== "string" || nonce === "") return false;
	const file = join(generationDir, CONSENT_FILE);
	if (!(await ownRecord(file))) return false;
	const claimed = join(generationDir, `${CONSENT_FILE}.claimed-${randomUUID()}`);
	try {
		await rename(file, claimed);
	} catch {
		return false;
	}
	try {
		const record = (await ownRecord(claimed)) ? await readJsonObject(claimed) : undefined;
		const age = record?.nonce === nonce ? ageOf(record.at, now) : undefined;
		if (age !== undefined && age <= CONSENT_MAX_AGE_MS) return true;
		if (record !== undefined) await link(claimed, file).catch(() => undefined);
		return false;
	} finally {
		await rm(claimed, { force: true });
	}
}

/** A regular file of this user that only this user can read or write; off POSIX, any regular file. */
async function ownRecord(file: string): Promise<boolean> {
	const stats = await lstat(file).catch(() => undefined);
	if (stats === undefined || !stats.isFile()) return false;
	const uid = process.getuid?.();
	return uid === undefined || (stats.uid === uid && (stats.mode & 0o077) === 0);
}
