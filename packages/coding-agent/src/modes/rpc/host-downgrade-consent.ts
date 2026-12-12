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
 */
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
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

/** Whether `nonce` names the fresh consent in `generationDir`; a matching consent is used up. */
export async function takeDowngradeConsent(
	generationDir: string | undefined,
	nonce: unknown,
	now: number = Date.now(),
): Promise<boolean> {
	if (generationDir === undefined || typeof nonce !== "string" || nonce === "") return false;
	const file = join(generationDir, CONSENT_FILE);
	const record = await readJsonObject(file);
	if (record?.nonce !== nonce) return false;
	const age = ageOf(record.at, now);
	if (age === undefined || age > CONSENT_MAX_AGE_MS) return false;
	await rm(file, { force: true });
	return true;
}
