// senpi#10078: a second `/login` added its key beside the first one, and the check asked about the first key again: after
// one wrong key every right one read as rejected, and a wrong key added beside a right one read as accepted.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthStorage } from "../../../src/core/auth-storage.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { SettingsManager } from "../../../src/core/settings-manager.ts";
import { InteractiveMode } from "../../../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../../../src/modes/interactive/theme/theme.ts";
import { catalogModel } from "../../../../ai/test/catalog-model.ts";

let dir: string;
let storage: AuthStorage;
let login: (key: string) => Promise<{ level: string; message: string }>;
let cancelled: () => Promise<{ level: string; message: string }>;
let asked: (string | null)[];

beforeEach(async () => {
	initTheme("dark");
	dir = mkdtempSync(join(tmpdir(), "senpi-10078-"));
	storage = AuthStorage.create(join(dir, "auth.json"));
	const modelRuntime = await ModelRuntime.create({
		credentials: storage,
		modelsPath: null,
		agentDir: dir,
		allowModelNetwork: false,
		settingsManager: SettingsManager.inMemory(),
	});
	asked = [];
	vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
		const key = new Headers(init?.headers).get("x-api-key");
		asked.push(key);
		return new Response("{}", { status: key?.startsWith("good") ? 200 : key?.startsWith("limited") ? 403 : 401 });
	});
	const model = catalogModel("anthropic", "anthropic-messages");
	const session = { modelRuntime, modelRegistry: { authStorage: storage, getAll: () => [model] }, model };
	const area = { clear: () => {}, addChild: () => {} };
	const open = async (answer: () => Promise<string>) => {
		asked = [];
		const verdict = Promise.withResolvers<{ level: string; message: string }>();
		const mode = Object.create(InteractiveMode.prototype, {
			session: { value: session },
			ui: { value: { setFocus: () => {}, requestRender: () => {} } },
			editorContainer: { value: area },
			rejectedApiKeys: { value: rejectedApiKeys },
			showAuthPrompt: { value: answer },
			completeProviderAuthentication: { value: async () => {} },
			showLoginFailure: { value: verdict.resolve },
		});
		await mode.showApiKeyLoginDialog("anthropic", "Anthropic");
		return await verdict.promise;
	};
	const rejectedApiKeys = new Map();
	login = (key) => open(async () => key);
	cancelled = () => open(() => Promise.reject(new Error("Login cancelled")));
});

afterEach(() => {
	vi.restoreAllMocks();
	rmSync(dir, { recursive: true, force: true });
});

const keys = () => storage.listSlots("anthropic").map((slot) => slot.key);

it("tests the key just entered, and puts it in the place of the one that was rejected", async () => {
	expect(await login("bad-1")).toMatchObject({ level: "error", message: expect.stringContaining("(401)") });
	expect(await cancelled()).toEqual({ level: "status", message: "Login cancelled" });
	expect(await login("good-1")).toEqual({ level: "status", message: "Anthropic accepted the API key." });
	expect(asked[0]).toBe("good-1");
	expect(keys()).toEqual(["good-1"]);
});

it("names a wrong key as rejected beside a right one, and replaces only the wrong one", async () => {
	await login("good-1");
	const verdict = await login("bad-1");
	expect(verdict).toMatchObject({ level: "error", message: expect.stringContaining("added beside") });
	expect(keys()).toEqual(["good-1", "bad-1"]);
	expect(storage.get("anthropic")).toMatchObject({ key: "good-1" });
	expect(await login("good-2")).toMatchObject({ level: "status" });
	expect(keys()).toEqual(["good-1", "good-2"]);
});

it("keeps every accepted key", async () => {
	await login("good-1");
	expect((await login("good-2")).message).toContain("accepted the API key. It was added beside");
	expect((await login("good-3")).message).toContain("added beside");
	expect(keys()).toEqual(["good-1", "good-2", "good-3"]);
});

it("leaves an account alone whose key was changed after it was rejected", async () => {
	await login("bad-1");
	await storage.modify("anthropic", async () => ({ type: "api_key", key: "good-0" }));
	await login("good-1");
	expect(keys()).toEqual(["good-0", "good-1"]);
});

it("replaces only a key answered with 401: one that may not list models stays", async () => {
	expect(await login("limited-1")).toMatchObject({ level: "error", message: expect.stringContaining("(403)") });
	expect((await login("good-1")).message).toContain("added beside");
	expect(keys()).toEqual(["limited-1", "good-1"]);
});
