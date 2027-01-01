// The operator's downgrade consent (senpi#7044), read through the real record on disk: what makes `allow_downgrade`
// count is a fresh, owner-only record of this user that names the presented nonce, used once.
import { chmod, mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { grantDowngradeConsent, takeDowngradeConsent } from "../../src/modes/rpc/host-downgrade-consent.ts";

const MAX_AGE_MS = 120_000;
const dirs: string[] = [];

afterEach(async () => {
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function consent(): Promise<{ dir: string; nonce: string; at: number }> {
	const dir = await mkdtemp(join(tmpdir(), "downgrade-consent-"));
	dirs.push(dir);
	const nonce = await grantDowngradeConsent(dir);
	if (nonce === undefined) throw new Error("no consent recorded");
	const record: unknown = JSON.parse(await readFile(join(dir, "downgrade-consent.json"), "utf8"));
	const at = typeof record === "object" && record !== null ? Reflect.get(record, "at") : undefined;
	if (typeof at !== "string") throw new Error("the consent record has no time");
	return { dir, nonce, at: Date.parse(at) };
}

describe("the operator's downgrade consent", () => {
	it("authorizes once, for the nonce it names", async () => {
		const { dir, nonce, at } = await consent();

		expect(await takeDowngradeConsent(dir, "another-nonce", at)).toBe(false);
		expect(await takeDowngradeConsent(dir, nonce, at)).toBe(true);
		expect(await takeDowngradeConsent(dir, nonce, at)).toBe(false);
	});

	it("does not count a matching record older than 120 s, and leaves it unused", async () => {
		const { dir, nonce, at } = await consent();

		expect(await takeDowngradeConsent(dir, nonce, at + MAX_AGE_MS + 1)).toBe(false);
		// Still there and unused: at the limit itself it counts.
		expect(await takeDowngradeConsent(dir, nonce, at + MAX_AGE_MS)).toBe(true);
	});

	// senpi#8571 review: read-verify-delete let every concurrent admit of one record through.
	it("admits exactly one of many concurrent requests presenting the same consent", async () => {
		const { dir, nonce, at } = await consent();

		const admitted = await Promise.all(Array.from({ length: 16 }, () => takeDowngradeConsent(dir, nonce, at)));

		expect(admitted.filter(Boolean)).toHaveLength(1);
		expect(await takeDowngradeConsent(dir, nonce, at)).toBe(false);
	});

	it("keeps the consent for its own nonce while wrong-nonce requests race it", async () => {
		const { dir, nonce, at } = await consent();

		const wrong = await Promise.all(Array.from({ length: 8 }, () => takeDowngradeConsent(dir, "another-nonce", at)));

		expect(wrong.some(Boolean)).toBe(false);
		expect(await takeDowngradeConsent(dir, nonce, at)).toBe(true);
	});

	it.skipIf(process.platform === "win32")("refuses a record that group or others can access", async () => {
		const { dir, nonce, at } = await consent();
		await chmod(join(dir, "downgrade-consent.json"), 0o644);

		expect(await takeDowngradeConsent(dir, nonce, at)).toBe(false);
	});

	it("refuses a record reached through a symlink", async () => {
		const real = await consent();
		const linked = await mkdtemp(join(tmpdir(), "downgrade-consent-link-"));
		dirs.push(linked);
		await symlink(join(real.dir, "downgrade-consent.json"), join(linked, "downgrade-consent.json"));

		expect(await takeDowngradeConsent(linked, real.nonce, real.at)).toBe(false);
	});
});
