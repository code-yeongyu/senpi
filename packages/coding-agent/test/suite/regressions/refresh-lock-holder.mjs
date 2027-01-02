import { AuthStorage } from "../../../src/core/auth-storage.ts";

const storage = AuthStorage.create(process.argv[2]);
process.stdin.resume();
await storage.withRefreshLock("fixture", "default", async () => {
	process.stdout.write("locked\n");
	await new Promise((resolve) => process.stdin.once("data", resolve));
});
