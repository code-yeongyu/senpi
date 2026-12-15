import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext, ExtensionToolContext } from "@code-yeongyu/senpi";
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { CodemodeSessionManager, CreateCodemodeSessionManagerOptions } from "../src/extension/session-manager.ts";
import senpiCodemode, { type CodemodeExtensionAPI } from "../src/index.ts";
import { fakeExtensionContext } from "./eval/fakes.ts";
import { hasPython3 } from "./py-kernel/fixtures.ts";

interface RegisteredHandler {
	readonly event: string;
	readonly handler: (event: unknown, ctx: ExtensionContext) => Promise<void> | void;
}

class SessionEnvPi implements CodemodeExtensionAPI {
	readonly handlers: RegisteredHandler[] = [];
	tool?: Parameters<CodemodeExtensionAPI["registerTool"]>[0];
	registerTool(tool: Parameters<CodemodeExtensionAPI["registerTool"]>[0]): void {
		this.tool = tool;
	}
	registerRemovedToolHint(): void {}
	on(event: string, handler: RegisteredHandler["handler"]): void {
		this.handlers.push({ event, handler });
	}
	executeTool(): Promise<never> {
		throw new Error("nested tool execution was not expected");
	}
	getActiveTools(): string[] {
		return ["eval"];
	}
	getAllTools(): readonly { readonly name: string }[] {
		return [{ name: "eval" }];
	}
	sendMessage(): void {}
	async emit(event: string, payload: unknown, ctx: ExtensionContext): Promise<void> {
		for (const entry of this.handlers.filter((handler) => handler.event === event)) {
			await entry.handler(payload, ctx);
		}
	}
}

class CapturedOptionsManager implements CodemodeSessionManager {
	async getKernel(): Promise<never> {
		throw new Error("kernel execution was not expected");
	}
	async dispose(): Promise<void> {}
	async complete(): Promise<{
		readonly text: string;
		readonly details: { readonly model: string; readonly structured: false };
	}> {
		return { text: "ok", details: { model: "fake/fake-model", structured: false } };
	}
}

const artifactsRoot = join(tmpdir(), `senpi-codemode-session-env-tests-${process.pid}`);
const directories: string[] = [];

afterAll(async () => {
	await rm(artifactsRoot, { recursive: true, force: true });
	await Promise.all(directories.map((directory) => rm(directory, { recursive: true, force: true })));
});

function sessionContext(
	sessionId: string,
	sessionFile: string | undefined,
	modelId: string,
	cwd: string,
): ExtensionToolContext {
	const base = fakeExtensionContext();
	const model: Model<Api> = {
		id: modelId,
		name: modelId,
		api: "fake-api",
		provider: "fake",
		baseUrl: "https://fake.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	};
	return {
		...base,
		cwd,
		goalStoreFile: sessionFile === undefined ? undefined : join(cwd, "goals", `${sessionId}.json`),
		sessionManager: {
			...base.sessionManager,
			getSessionId: () => sessionId,
			getSessionFile: () => sessionFile,
		},
		model,
		...(sessionFile === undefined ? {} : { thinkingLevel: "high" as const }),
	};
}

async function sessionCwd(): Promise<string> {
	const cwd = await mkdtemp(join(tmpdir(), "senpi-codemode-session-env-"));
	directories.push(cwd);
	await mkdir(join(cwd, ".senpi"), { recursive: true });
	return cwd;
}

describe("codemode extension session environment", () => {
	// senpi#8614: the first eval can already be on a different model from session_start.
	for (const language of ["js", "py"] as const) {
		it(`keeps ${language} bindings but refreshes the model environment on each call`, async (t) => {
			if (language === "py" && !(await hasPython3())) t.skip("python3 is not installed");
			const cwd = await sessionCwd();
			const pi = new SessionEnvPi();
			senpiCodemode(pi);
			const start = sessionContext("switch", join(artifactsRoot, "switch.jsonl"), "initial", cwd);
			await pi.emit("session_start", { reason: "startup", sessionId: "switch" }, start);
			try {
				const run = async (ctx: ExtensionToolContext, code: string) => {
					await pi.emit("model_select", { model: ctx.model }, ctx);
					if (!pi.tool) throw new Error("eval was not registered");
					const result = await pi.tool.execute(
						crypto.randomUUID(),
						{ language, code, summary: "Read model" },
						undefined,
						undefined,
						ctx,
					);
					return result.content.map((item) => (item.type === "text" ? item.text : "")).join("");
				};
				if (!start.model) throw new Error("missing test model");
				const next = {
					...start,
					model: { ...start.model, id: "next", provider: "beta" },
					thinkingLevel: undefined,
				};
				const save = language === "js" ? 'const saved = env("PI_MODEL")' : 'saved = env("PI_MODEL")';
				const probe =
					language === "js"
						? `
					print(saved, env("PI_PROVIDER"), env("PI_MODEL"), env("PI_REASONING_LEVEL"))
					print(process.getBuiltinModule("node:child_process").execFileSync(process.execPath,
						["-p", "'child:' + process.env.PI_PROVIDER + '/' + process.env.PI_MODEL"], { encoding: "utf8" }))
				`
						: [
								"import subprocess, sys",
								'print(saved, env("PI_PROVIDER"), env("PI_MODEL"), env("PI_REASONING_LEVEL"))',
								`print(subprocess.check_output([sys.executable, "-c", "import os; print('child:' + os.environ['PI_PROVIDER'] + '/' + os.environ['PI_MODEL'])"], text=True))`,
							].join("\n");
				const first = await run(next, `${save}\n${probe}`);
				expect(first).toContain("next beta next");
				expect(first).toContain("child:beta/next");
				expect(first).not.toContain("high");
				const second = await run(
					{ ...next, model: { ...next.model, id: "last", provider: "gamma" }, thinkingLevel: "low" },
					probe,
				);
				expect(second).toContain("next gamma last low");
				expect(second).toContain("child:gamma/last");
				const providerOnly = await run(
					{ ...next, model: { ...next.model, id: "last", provider: "delta" } },
					'print(env("PI_PROVIDER"), env("PI_MODEL"))',
				);
				expect(providerOnly).toContain("delta last");
			} finally {
				await pi.emit("session_shutdown", {}, start);
			}
		});
	}

	// #8614: a run frame arrives too late for code that runs when the interpreter starts.
	it("starts Python with the selected provider even when the model id stays the same", async (t) => {
		if (!(await hasPython3())) t.skip("python3 is not installed");
		const cwd = await sessionCwd();
		await writeFile(
			join(cwd, "sitecustomize.py"),
			'import os\nos.environ["QA_AT_START"] = os.getenv("PI_PROVIDER", "") + "/" + os.getenv("PI_MODEL", "")\n',
		);
		vi.stubEnv("PYTHONPATH", cwd);
		const pi = new SessionEnvPi();
		senpiCodemode(pi);
		const start = sessionContext("cold", undefined, "initial", cwd);
		if (!start.model) throw new Error("missing test model");
		try {
			await pi.emit("session_start", { reason: "startup", sessionId: "cold" }, start);
			const next = { ...start, model: { ...start.model, id: "next", provider: "beta" } };
			const last = { ...next, model: { ...next.model, provider: "gamma" } };
			await pi.emit("model_select", { model: next.model }, next);
			await pi.emit("model_select", { model: last.model }, last);
			if (!pi.tool) throw new Error("eval was not registered");
			const result = await pi.tool.execute(
				crypto.randomUUID(),
				{ language: "py", code: 'print(env("QA_AT_START"))', summary: "Read Python startup environment" },
				undefined,
				undefined,
				last,
			);
			expect(result.content).toContainEqual(
				expect.objectContaining({ type: "text", text: expect.stringContaining("gamma/next") }),
			);
		} finally {
			vi.unstubAllEnvs();
			await pi.emit("session_shutdown", {}, start);
		}
	});

	it("resolves the session environment from the session context on every session start", async () => {
		const cwd = await sessionCwd();
		const pi = new SessionEnvPi();
		const captured: CreateCodemodeSessionManagerOptions[] = [];
		senpiCodemode(pi, {
			createSessionManager: (options) => {
				captured.push(options);
				return new CapturedOptionsManager();
			},
		});

		await pi.emit(
			"session_start",
			{ reason: "startup", sessionId: "extension-session-a" },
			sessionContext("extension-session-a", join(artifactsRoot, "session-a.jsonl"), "fake-model-a", cwd),
		);
		await pi.emit(
			"session_before_switch",
			{},
			sessionContext("extension-session-a", join(artifactsRoot, "session-a.jsonl"), "fake-model-a", cwd),
		);
		await pi.emit(
			"session_start",
			{ reason: "startup", sessionId: "extension-session-b" },
			sessionContext("extension-session-b", undefined, "fake-model-b", cwd),
		);

		expect(captured).toHaveLength(2);
		expect(captured[0]?.sessionId).toBe("extension-session-a");
		expect(captured[0]?.sessionEnv).toEqual({
			PI_SESSION_ID: "extension-session-a",
			PI_SESSION_CWD: cwd,
			PI_GOAL_STORE_FILE: join(cwd, "goals", "extension-session-a.json"),
			PI_SESSION_FILE: join(artifactsRoot, "session-a.jsonl"),
			PI_PROVIDER: "fake",
			PI_MODEL: "fake-model-a",
			PI_REASONING_LEVEL: "high",
		});
		expect(captured[1]?.sessionId).toBe("extension-session-b");
		expect(captured[1]?.sessionEnv).toEqual({
			PI_SESSION_ID: "extension-session-b",
			PI_SESSION_CWD: cwd,
			PI_PROVIDER: "fake",
			PI_MODEL: "fake-model-b",
		});
	});
});
