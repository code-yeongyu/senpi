// senpi#9711: the model runtime refreshed once when it was created and again after the extensions had registered their
// providers. Nothing read the first result.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
	createAgentSessionFromServices,
	createAgentSessionServices,
} from "../../../src/core/agent-session-services.ts";
import { ModelRuntime } from "../../../src/core/model-runtime.ts";
import { SessionManager } from "../../../src/core/session-manager.ts";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "senpi-9711-refresh-"));
	// The online start adds its own background catalog refresh, which is not the one under test.
	vi.stubEnv("PI_OFFLINE", "1");
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	rmSync(root, { recursive: true, force: true });
});

const model = (id: string) => ({
	id,
	name: id,
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 4096,
});
const provider = (id: string) => ({
	baseUrl: `https://${id}.test/v1`,
	apiKey: `${id}-key`,
	api: "openai-completions",
	models: [model(`${id}-model`)],
});

it.each([
	{ from: "an extension", defaultProvider: "from-extension" },
	{ from: "models.json", defaultProvider: "from-config" },
])("refreshes the models once per start and picks the default model of $from", async ({ defaultProvider }) => {
	// Given: one provider in models.json and one an extension registers while it loads.
	const agentDir = join(root, "agent");
	const cwd = join(root, "project");
	mkdirSync(join(agentDir, "extensions"), { recursive: true });
	mkdirSync(cwd);
	writeFileSync(
		join(agentDir, "models.json"),
		JSON.stringify({ providers: { "from-config": provider("from-config") } }),
	);
	writeFileSync(
		join(agentDir, "extensions", "provider.ts"),
		`export default (pi) => pi.registerProvider("from-extension", ${JSON.stringify(provider("from-extension"))});\n`,
	);
	writeFileSync(
		join(agentDir, "settings.json"),
		JSON.stringify({ defaultProvider, defaultModel: `${defaultProvider}-model` }),
	);
	const refresh = ModelRuntime.prototype.refresh;
	const providersAtRefresh: boolean[] = [];
	vi.spyOn(ModelRuntime.prototype, "refresh").mockImplementation(function (this: ModelRuntime, ...args) {
		providersAtRefresh.push(this.getProvider("from-extension") !== undefined);
		return refresh.apply(this, args);
	});

	// When
	const services = await createAgentSessionServices({ cwd, agentDir });
	const { session } = await createAgentSessionFromServices({ services, sessionManager: SessionManager.inMemory(cwd) });

	// Then: the only refresh saw the extension's provider, and the default model is chosen as before.
	try {
		expect(providersAtRefresh).toEqual([true]);
		expect(`${session.model?.provider}/${session.model?.id}`).toBe(`${defaultProvider}/${defaultProvider}-model`);
	} finally {
		session.dispose();
	}
});
