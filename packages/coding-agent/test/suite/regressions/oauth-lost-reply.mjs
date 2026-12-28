import { AuthStorage } from "../../../src/core/auth-storage.ts";

const storage = AuthStorage.create(process.argv[2]);
const modify = storage.modify.bind(storage);
let answered = false;
storage.modify = async (...args) => {
	if (answered) {
		process.stdout.write("answered\n");
		await new Promise((resolve) => process.stdin.once("data", resolve));
	}
	return modify(...args);
};
await storage.refreshOAuthCredential("fixture", {
	async refresh() {
		answered = true;
		return { type: "oauth", access: "fresh", refresh: "rotated", expires: Date.now() + 3_600_000 };
	},
});
