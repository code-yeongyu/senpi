import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { removeCredentialAccount } from "../src/core/credential-accounts.ts";

let dir: string;
let path: string;
const provider = "fixture";
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "account-removal-"));
	path = join(dir, "auth.json");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// Both the old delete path and the atomic modify path must see the same competing commit.
function beforeWrite(store: AuthStorage, write: () => Promise<void>) {
	const modify = store.modify.bind(store);
	const drop = store.delete.bind(store);
	store.modify = async (...args) => {
		await write();
		return modify(...args);
	};
	store.delete = async (...args) => {
		await write();
		return drop(...args);
	};
}

const old = { access: "old-access", refresh: "old-refresh", expires: 1 };
const fresh = { access: "new-access", refresh: "new-refresh", expires: 2 };
test("removal preserves a sibling's concurrent OAuth token rotation", async () => {
	const remover = AuthStorage.create(path);
	await remover.modify(provider, async () => ({
		type: "oauth",
		...old,
		accounts: [
			{ name: "default", ...old },
			{ name: "work", access: "work", refresh: "work", expires: 1 },
		],
	}));
	const writer = AuthStorage.create(path);
	beforeWrite(remover, async () => {
		writer.setSlot(provider, { name: "default", ...fresh });
	});
	await removeCredentialAccount(remover, provider, "work", {});
	const persisted = AuthStorage.create(path);
	expect(persisted.listSlots(provider)).toEqual([{ name: "default", ...fresh }]);
	expect(await persisted.readSlot(provider, "default")).toMatchObject(fresh);
});

test("removing the formerly last account keeps a concurrent login", async () => {
	const remover = AuthStorage.create(path);
	await remover.modify(provider, async () => ({
		type: "api_key",
		key: "old",
		accounts: [{ name: "only", key: "old", source: "login" }],
	}));
	const writer = AuthStorage.create(path);
	beforeWrite(remover, async () => {
		writer.setSlot(provider, { name: "fresh", key: "fresh", source: "login" });
	});
	await removeCredentialAccount(remover, provider, "only", {});
	const persisted = AuthStorage.create(path);
	expect(persisted.listSlots(provider)).toEqual([{ name: "fresh", key: "fresh", source: "login" }]);
});
