/**
 * senpi#8183: signing out a provider that also has a shadowed legacy-key duplicate must:
 * 1. Revoke differing refresh tokens held by the duplicate (and report unconfirmed if revocation cannot complete).
 * 2. Deduplicate identical (refresh, clientId) targets so one revocation POST is sent.
 * 3. Treat a flat duplicate (no `accounts` list) as slot `default`, and also match by token equality when canonical
 *    signs out a named slot, leaving an unrelated flat duplicate untouched.
 * 4. Clear stale top-level tokens on the duplicate during a one-account sign-out when top-level mirrors the signed-out
 *    slot (matching non-empty `access` OR `refresh`) or when no surviving active sibling remains.
 * 5. Forward `modifyWithShadows` through `RuntimeCredentials` so the same guarantees hold behind the runtime wrapper.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type OAuthAuth, revokeStoredOAuth } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { RuntimeCredentials } from "../../../src/core/runtime-credentials.ts";

const PROVIDER = "chatgpt-subscription";
const LEGACY_PROVIDER = "openai-codex";

type SlotSpec = { name: string; access: string; refresh: string; clientId?: string | null };

function baseOAuth(clientId: string | null = "oaiapp_synthetic") {
	return {
		type: "oauth" as const,
		route: "siwc" as const,
		expires: 2_600_000_000_000,
		...(clientId === null ? {} : { clientId }),
		hostId: "urn:uuid:e61bbe28-07ef-466d-8e5d-a344f94ab305",
	};
}

function pooled(
	slots: SlotSpec[],
	flat: { access: string; refresh: string; idToken?: string; clientId?: string | null } = {
		access: slots[0]?.access ?? "",
		refresh: slots[0]?.refresh ?? "",
	},
) {
	return {
		...baseOAuth(flat.clientId),
		access: flat.access,
		refresh: flat.refresh,
		...(flat.idToken === undefined ? {} : { idToken: flat.idToken }),
		accounts: slots.map((slot) => ({
			...baseOAuth(slot.clientId),
			name: slot.name,
			access: slot.access,
			refresh: slot.refresh,
		})),
	};
}

function flatOAuth(access: string, refresh: string, clientId: string | null = "oaiapp_synthetic") {
	return { ...baseOAuth(clientId), access, refresh };
}

function writeBehindLoad(agentDir: string, data: Record<string, unknown>): void {
	writeFileSync(join(agentDir, "auth.json"), JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
}

function storedFile(agentDir: string): Record<string, unknown> {
	return JSON.parse(readFileSync(join(agentDir, "auth.json"), "utf-8")) as Record<string, unknown>;
}

function liveTokens(entry: unknown): string[] {
	return JSON.stringify(entry ?? {}).match(/"(?:access|refresh)":"[^"]+"/g) ?? [];
}

function fakeOAuth() {
	const revoked: { token: string; clientId: string }[] = [];
	const oauth: OAuthAuth = {
		name: "Synthetic OAuth",
		login: async () => {
			throw new Error("unused");
		},
		refresh: async (credential) => credential,
		toAuth: async (credential) => ({ apiKey: credential.access }),
		revoke: async (credential) => {
			if (!credential.refresh || typeof credential.clientId !== "string" || !credential.clientId.trim()) {
				return { status: "remote_revocation_unconfirmed" };
			}
			revoked.push({ token: credential.refresh, clientId: credential.clientId });
			return { status: "revoked" };
		},
	};
	return { oauth, revoked };
}

const agentDirs: string[] = [];

function makeAgentDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "senpi-8183-"));
	agentDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.unstubAllGlobals();
	while (agentDirs.length > 0) {
		const dir = agentDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("sign-out revokes and clears shadowed legacy duplicates (senpi#8183)", () => {
	it("revokes a differing refresh token held by the shadowed duplicate on full sign-out", async () => {
		const { oauth, revoked } = fakeOAuth();
		const agentDir = makeAgentDir();
		const storage = AuthStorage.create(join(agentDir, "auth.json"));
		writeBehindLoad(agentDir, {
			[PROVIDER]: pooled([{ name: "work", access: "canonical-access", refresh: "canonical-refresh" }]),
			[LEGACY_PROVIDER]: pooled([{ name: "work", access: "legacy-access", refresh: "legacy-refresh" }]),
		});

		const revocation = await revokeStoredOAuth(storage, PROVIDER, oauth);

		expect(revocation?.status).toBe("revoked");
		expect(revoked.map((entry) => entry.token).sort()).toEqual(["canonical-refresh", "legacy-refresh"]);
		const stored = storedFile(agentDir);
		expect(liveTokens(stored[PROVIDER])).toEqual([]);
		expect(liveTokens(stored[LEGACY_PROVIDER])).toEqual([]);
		expect(stored[LEGACY_PROVIDER]).toMatchObject({ signedOut: true });
	});

	it("revokes differing duplicate tokens through RuntimeCredentials", async () => {
		const { oauth, revoked } = fakeOAuth();
		const agentDir = makeAgentDir();
		const storage = AuthStorage.create(join(agentDir, "auth.json"));
		const wrapped = new RuntimeCredentials(storage);
		writeBehindLoad(agentDir, {
			[PROVIDER]: pooled([{ name: "work", access: "canonical-access", refresh: "canonical-refresh" }]),
			[LEGACY_PROVIDER]: pooled([{ name: "work", access: "legacy-access", refresh: "legacy-refresh" }]),
		});

		const revocation = await revokeStoredOAuth(wrapped, PROVIDER, oauth);

		expect(revocation?.status).toBe("revoked");
		expect(revoked.map((entry) => entry.token).sort()).toEqual(["canonical-refresh", "legacy-refresh"]);
		expect(liveTokens(storedFile(agentDir)[LEGACY_PROVIDER])).toEqual([]);
	});

	it("deduplicates identical (refresh, clientId) targets across canonical and duplicate", async () => {
		const { oauth, revoked } = fakeOAuth();
		const agentDir = makeAgentDir();
		const storage = AuthStorage.create(join(agentDir, "auth.json"));
		writeBehindLoad(agentDir, {
			[PROVIDER]: pooled([{ name: "work", access: "shared-access", refresh: "shared-refresh" }]),
			[LEGACY_PROVIDER]: pooled([{ name: "work", access: "shared-access", refresh: "shared-refresh" }]),
		});

		const revocation = await revokeStoredOAuth(storage, PROVIDER, oauth);

		expect(revocation?.status).toBe("revoked");
		expect(revoked).toEqual([{ token: "shared-refresh", clientId: "oaiapp_synthetic" }]);
	});

	it("reports remote_revocation_unconfirmed when a cleared duplicate slot is missing clientId", async () => {
		const { oauth, revoked } = fakeOAuth();
		const agentDir = makeAgentDir();
		const storage = AuthStorage.create(join(agentDir, "auth.json"));
		writeBehindLoad(agentDir, {
			[PROVIDER]: pooled([{ name: "work", access: "canonical-access", refresh: "canonical-refresh" }]),
			[LEGACY_PROVIDER]: pooled(
				[{ name: "work", access: "legacy-access", refresh: "legacy-refresh", clientId: null }],
				{ access: "legacy-access", refresh: "legacy-refresh", clientId: null },
			),
		});

		const revocation = await revokeStoredOAuth(storage, PROVIDER, oauth);

		expect(revocation?.status).toBe("remote_revocation_unconfirmed");
		expect(revoked).toEqual([{ token: "canonical-refresh", clientId: "oaiapp_synthetic" }]);
		expect(liveTokens(storedFile(agentDir)[LEGACY_PROVIDER])).toEqual([]);
	});

	it("drops a non-OAuth duplicate on full sign-out", async () => {
		const { oauth } = fakeOAuth();
		const agentDir = makeAgentDir();
		const storage = AuthStorage.create(join(agentDir, "auth.json"));
		writeBehindLoad(agentDir, {
			[PROVIDER]: pooled([{ name: "work", access: "canonical-access", refresh: "canonical-refresh" }]),
			[LEGACY_PROVIDER]: { type: "api_key", key: "legacy-api-key" },
		});

		const revocation = await revokeStoredOAuth(storage, PROVIDER, oauth);

		expect(revocation?.status).toBe("revoked");
		expect(storedFile(agentDir)[LEGACY_PROVIDER]).toBeUndefined();
	});

	it("clears and revokes a flat duplicate on one-account sign-out of default", async () => {
		const { oauth, revoked } = fakeOAuth();
		const agentDir = makeAgentDir();
		const storage = AuthStorage.create(join(agentDir, "auth.json"));
		writeBehindLoad(agentDir, {
			[PROVIDER]: pooled([
				{ name: "default", access: "canonical-default-access", refresh: "canonical-default-refresh" },
				{ name: "personal", access: "canonical-personal-access", refresh: "canonical-personal-refresh" },
			]),
			[LEGACY_PROVIDER]: flatOAuth("legacy-flat-access", "legacy-flat-refresh"),
		});

		const revocation = await revokeStoredOAuth(storage, PROVIDER, oauth, { slotId: "default" });

		expect(revocation?.status).toBe("revoked");
		expect(revoked.map((entry) => entry.token).sort()).toEqual([
			"canonical-default-refresh",
			"legacy-flat-refresh",
		]);
		const legacy = storedFile(agentDir)[LEGACY_PROVIDER];
		expect(liveTokens(legacy)).toEqual([]);
		expect(legacy).toMatchObject({ signedOut: true, access: "", refresh: "" });
	});

	it("clears a flat duplicate matching a named slot by token, leaving an unrelated flat duplicate intact", async () => {
		const matched = fakeOAuth();
		const matchedDir = makeAgentDir();
		const matchedStorage = AuthStorage.create(join(matchedDir, "auth.json"));
		writeBehindLoad(matchedDir, {
			[PROVIDER]: pooled([
				{ name: "work", access: "work-access", refresh: "work-refresh" },
				{ name: "personal", access: "personal-access", refresh: "personal-refresh" },
			]),
			[LEGACY_PROVIDER]: flatOAuth("work-access", "work-refresh"),
		});

		const first = await revokeStoredOAuth(matchedStorage, PROVIDER, matched.oauth, { slotId: "work" });
		expect(first?.status).toBe("revoked");
		expect(matched.revoked).toEqual([{ token: "work-refresh", clientId: "oaiapp_synthetic" }]);
		expect(liveTokens(storedFile(matchedDir)[LEGACY_PROVIDER])).toEqual([]);
		expect(storedFile(matchedDir)[LEGACY_PROVIDER]).toMatchObject({ signedOut: true });

		const unrelated = fakeOAuth();
		const unrelatedDir = makeAgentDir();
		const unrelatedStorage = AuthStorage.create(join(unrelatedDir, "auth.json"));
		writeBehindLoad(unrelatedDir, {
			[PROVIDER]: pooled([
				{ name: "work", access: "work-access", refresh: "work-refresh" },
				{ name: "personal", access: "personal-access", refresh: "personal-refresh" },
			]),
			[LEGACY_PROVIDER]: flatOAuth("other-access", "other-refresh"),
		});

		const second = await revokeStoredOAuth(unrelatedStorage, PROVIDER, unrelated.oauth, { slotId: "work" });
		expect(second?.status).toBe("revoked");
		expect(unrelated.revoked).toEqual([{ token: "work-refresh", clientId: "oaiapp_synthetic" }]);
		expect(storedFile(unrelatedDir)[LEGACY_PROVIDER]).toMatchObject({
			access: "other-access",
			refresh: "other-refresh",
		});
	});

	it("clears top-level tokens in the duplicate on one-account sign-out when only access matches or no active sibling remains", async () => {
		const sibling = fakeOAuth();
		const siblingDir = makeAgentDir();
		const siblingStorage = AuthStorage.create(join(siblingDir, "auth.json"));
		writeBehindLoad(siblingDir, {
			[PROVIDER]: pooled([
				{ name: "work", access: "canonical-work-access", refresh: "canonical-work-refresh" },
				{ name: "personal", access: "canonical-personal-access", refresh: "canonical-personal-refresh" },
			]),
			[LEGACY_PROVIDER]: pooled(
				[
					{ name: "work", access: "legacy-work-access", refresh: "legacy-work-refresh" },
					{ name: "personal", access: "legacy-personal-access", refresh: "legacy-personal-refresh" },
				],
				{ access: "legacy-work-access", refresh: "stale-rotated-refresh", idToken: "stale-id-token" },
			),
		});

		await revokeStoredOAuth(siblingStorage, PROVIDER, sibling.oauth, { slotId: "work" });
		const legacyWithSibling = storedFile(siblingDir)[LEGACY_PROVIDER] as Record<string, unknown>;
		expect(legacyWithSibling.access).toBe("legacy-personal-access");
		expect(legacyWithSibling.refresh).toBe("legacy-personal-refresh");
		expect(legacyWithSibling.idToken).toBeUndefined();

		const last = fakeOAuth();
		const lastDir = makeAgentDir();
		const lastStorage = AuthStorage.create(join(lastDir, "auth.json"));
		writeBehindLoad(lastDir, {
			[PROVIDER]: pooled([{ name: "work", access: "canonical-work-access", refresh: "canonical-work-refresh" }]),
			[LEGACY_PROVIDER]: pooled([{ name: "work", access: "legacy-work-access", refresh: "legacy-work-refresh" }], {
				access: "orphan-flat-access",
				refresh: "orphan-flat-refresh",
				idToken: "orphan-id-token",
			}),
		});

		await revokeStoredOAuth(lastStorage, PROVIDER, last.oauth, { slotId: "work" });
		const legacyLast = storedFile(lastDir)[LEGACY_PROVIDER] as Record<string, unknown>;
		expect(liveTokens(legacyLast)).toEqual([]);
		expect(legacyLast.signedOut).toBe(true);
		expect(legacyLast.idToken).toBeUndefined();
	});

	it("revokes an independent flat top-level refresh token on full sign-out", async () => {
		const { oauth, revoked } = fakeOAuth();
		const agentDir = makeAgentDir();
		const storage = AuthStorage.create(join(agentDir, "auth.json"));
		writeBehindLoad(agentDir, {
			[PROVIDER]: pooled([{ name: "work", access: "canonical-access", refresh: "canonical-refresh" }], {
				access: "flat-canonical-access",
				refresh: "flat-canonical-refresh",
			}),
			[LEGACY_PROVIDER]: pooled([{ name: "work", access: "legacy-access", refresh: "legacy-refresh" }], {
				access: "flat-legacy-access",
				refresh: "flat-legacy-refresh",
			}),
		});

		const revocation = await revokeStoredOAuth(storage, PROVIDER, oauth);

		expect(revocation?.status).toBe("revoked");
		expect(revoked.map((entry) => entry.token).sort()).toEqual([
			"canonical-refresh",
			"flat-canonical-refresh",
			"flat-legacy-refresh",
			"legacy-refresh",
		]);
		expect(liveTokens(storedFile(agentDir)[PROVIDER])).toEqual([]);
		expect(liveTokens(storedFile(agentDir)[LEGACY_PROVIDER])).toEqual([]);
	});

	it("clears a flat duplicate via direct AuthStorage.modify one-account sign-out", async () => {
		const agentDir = makeAgentDir();
		const storage = AuthStorage.create(join(agentDir, "auth.json"));
		writeBehindLoad(agentDir, {
			[PROVIDER]: pooled([
				{ name: "work", access: "work-access", refresh: "work-refresh" },
				{ name: "personal", access: "personal-access", refresh: "personal-refresh" },
			]),
			[LEGACY_PROVIDER]: flatOAuth("work-access", "work-refresh"),
		});

		await storage.modify(PROVIDER, async (current) => {
			if (current?.type !== "oauth" || !Array.isArray(current.accounts)) throw new Error("Missing pool");
			return {
				...current,
				accounts: current.accounts.map((account) =>
					account.name === "work" ? { ...account, access: "", refresh: "", expires: 0, signedOut: true } : account,
				),
			};
		});

		const legacy = storedFile(agentDir)[LEGACY_PROVIDER];
		expect(liveTokens(legacy)).toEqual([]);
		expect(legacy).toMatchObject({ signedOut: true });
	});
});
