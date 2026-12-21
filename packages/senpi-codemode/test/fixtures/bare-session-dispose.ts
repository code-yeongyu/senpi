import assert from "node:assert/strict";
import { join } from "node:path";
import {
	AuthStorage,
	createAgentSession,
	DefaultResourceLoader,
	SessionManager,
	SettingsManager,
} from "@code-yeongyu/senpi";

const cwd = process.cwd();
const agentDir = join(cwd, "agent");
const settingsManager = SettingsManager.inMemory();
const resourceLoader = new DefaultResourceLoader({
	cwd,
	agentDir,
	settingsManager,
	noSkills: true,
	noThemes: true,
	noContextFiles: true,
	noPromptTemplates: true,
});
await resourceLoader.reload();
const { session } = await createAgentSession({
	cwd,
	agentDir,
	settingsManager,
	resourceLoader,
	authStorage: AuthStorage.inMemory(),
	sessionManager: SessionManager.inMemory(cwd),
});
const errors: string[] = [];
session.extensionRunner.onError((event) => errors.push(event.error));
const completed: string[] = [];
try {
	await session.bindExtensions({ mode: "print" });
	for (const language of process.argv.slice(2)) {
		const result = await session.executeTool("eval", { language, code: "print(37 + 5)", summary: "Start kernel" });
		assert.ok(
			result.content.some((part) => part.type === "text" && part.text.includes("42")),
			language,
		);
		completed.push(language);
	}
} finally {
	// No explicit session_shutdown: retirement invalidates the host before the final wake notification.
	session.dispose();
	await session.whenToolChildClosed();
}
assert.deepEqual(errors, []);
process.once("beforeExit", () => console.log(`natural exit: ${completed.join(",")}`));
