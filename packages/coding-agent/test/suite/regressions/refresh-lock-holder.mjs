import { AuthStorage } from "../../../src/core/auth-storage.ts";

const storage = AuthStorage.create(process.argv[2]);
process.stdin.resume();
const hold = async (stage) => {
	process.stdout.write(`${stage}\n`);
	await new Promise((resolve) => process.stdin.once("data", resolve));
};

if (process.argv[3] === "lock") {
	await storage.withRefreshLock("fixture", "default", () => hold("locked"));
} else {
	const modify = storage.modify.bind(storage);
	let answered = false;
	storage.modify = async (...args) => {
		if (answered) await hold("answered");
		return modify(...args);
	};
	await storage.refreshOAuthCredential("fixture", {
		async refresh() {
			answered = true;
			return { type: "oauth", access: "fresh", refresh: "rotated", expires: Date.now() + 3_600_000 };
		},
	});
}
