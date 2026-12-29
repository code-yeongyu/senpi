import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import nestedAgentsMd from "../../../src/core/extensions/builtin/nested-agents-md/index.ts";
import type { ExtensionAPI } from "../../../src/core/extensions/types.ts";

let root: string;

function writeFile(relativePath: string, content: string): string {
	const filePath = join(root, relativePath);
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, content, "utf-8");
	return filePath;
}

function createHarness(cwd: string) {
	const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
	const host = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
		},
		registerFlag: () => {},
		getFlag: () => false,
		registerCommand: () => {},
		appendEntry: () => {},
	};
	nestedAgentsMd(host as unknown as ExtensionAPI);
	const ctx = {
		cwd,
		hasUI: false,
		sessionManager: { getSessionId: () => "session-10038" },
		ui: {
			notify: () => {},
			setStatus: () => {},
			setWidget: () => {},
		},
	};
	const emit = async (event: string, payload: unknown) => {
		let result: unknown;
		for (const handler of handlers.get(event) ?? []) result = await handler(payload, ctx);
		return result;
	};
	return { emit };
}

beforeEach(() => {
	root = realpathSync.native(mkdtempSync(join(tmpdir(), "senpi-10038-")));
	writeFile("repo/pkg/AGENTS.md", "The package codeword is OSPREY-17.\n");
	writeFile("repo/pkg/note.txt", "hello\n");
	writeFile("repo/pkg/sub/AGENTS.md", "The sub codeword is FALCON-42.\n");
	writeFile("repo/pkg/sub/detail.txt", "world\n");
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

describe("nested-agents-md deduplicates loaded context files (#10038)", () => {
	it("skips a file already loaded in systemPromptOptions.contextFiles, including after compaction, while injecting other nested AGENTS.md files once", async () => {
		const cwd = join(root, "repo");
		const pkgAgents = join(cwd, "pkg", "AGENTS.md");
		const pkgNote = join(cwd, "pkg", "note.txt");
		const subDetail = join(cwd, "pkg", "sub", "detail.txt");
		const harness = createHarness(cwd);

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("before_agent_start", {
			type: "before_agent_start",
			prompt: "read pkg/note.txt",
			systemPrompt: "BASE",
			systemPromptOptions: {
				cwd,
				contextFiles: [{ path: pkgAgents, content: "The package codeword is OSPREY-17.\n" }],
			},
		});

		const firstRead = (await harness.emit("tool_result", {
			type: "tool_result",
			toolName: "read",
			toolCallId: "c1",
			input: { path: pkgNote },
			content: [{ type: "text", text: "hello\n" }],
			isError: false,
		})) as { content?: Array<{ text?: string }> } | undefined;

		expect(firstRead).toBeUndefined();

		const subRead = (await harness.emit("tool_result", {
			type: "tool_result",
			toolName: "read",
			toolCallId: "c2",
			input: { path: subDetail },
			content: [{ type: "text", text: "world\n" }],
			isError: false,
		})) as { content?: Array<{ text?: string }> } | undefined;

		const subText = subRead?.content?.map((block) => block.text ?? "").join("\n") ?? "";
		expect(subText).toContain("FALCON-42");
		expect(subText).not.toContain("OSPREY-17");

		await harness.emit("session_compact", { type: "session_compact", accepted: true });

		const afterCompactRead = (await harness.emit("tool_result", {
			type: "tool_result",
			toolName: "read",
			toolCallId: "c3",
			input: { path: pkgNote },
			content: [{ type: "text", text: "hello\n" }],
			isError: false,
		})) as { content?: Array<{ text?: string }> } | undefined;

		expect(afterCompactRead).toBeUndefined();
	});

	it("skips a context file matched through a symlink real path", async () => {
		const cwd = join(root, "repo");
		const linkedDir = join(root, "repo-link");
		symlinkSync(cwd, linkedDir, "junction");
		const linkedAgents = join(linkedDir, "pkg", "AGENTS.md");
		const pkgNote = join(cwd, "pkg", "note.txt");
		const harness = createHarness(cwd);

		await harness.emit("session_start", { type: "session_start", reason: "startup" });
		await harness.emit("before_agent_start", {
			type: "before_agent_start",
			prompt: "read pkg/note.txt",
			systemPrompt: "BASE",
			systemPromptOptions: {
				cwd,
				contextFiles: [{ path: linkedAgents, content: "The package codeword is OSPREY-17.\n" }],
			},
		});

		const readResult = (await harness.emit("tool_result", {
			type: "tool_result",
			toolName: "read",
			toolCallId: "c1",
			input: { path: pkgNote },
			content: [{ type: "text", text: "hello\n" }],
			isError: false,
		})) as { content?: Array<{ text?: string }> } | undefined;

		expect(readResult).toBeUndefined();
	});
});
