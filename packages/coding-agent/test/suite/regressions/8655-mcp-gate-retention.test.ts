import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";
import { createEventBus } from "../../../src/core/event-bus.ts";
import { createMcpExtension } from "../../../src/core/extensions/builtin/mcp/index.ts";
import { McpService } from "../../../src/core/extensions/builtin/mcp/service.ts";
import { isMcpNativeToolSearchEnabled } from "../../../src/core/extensions/builtin/tool-search/native-search.ts";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../../src/core/extensions/loader.ts";

class SearchEnabled extends McpService {
	override getNativeToolSearchSetting(): boolean {
		return true;
	}
}

async function load() {
	const service = new SearchEnabled();
	const extension = await loadExtensionFromFactory(
		createMcpExtension(service),
		process.cwd(),
		createEventBus(),
		createExtensionRuntime(),
		"<builtin:mcp>",
	);
	return {
		service: new WeakRef(service),
		async quit() {
			for (const handler of extension.handlers.get("session_shutdown") ?? [])
				await handler({ type: "session_shutdown", reason: "quit" }, {});
		},
	};
}

async function closePair() {
	const first = await load();
	const second = await load();
	await first.quit();
	expect(isMcpNativeToolSearchEnabled()).toBe(true);
	await second.quit();
	return [first.service, second.service];
}

// #8655: even the last closed worker must be collectable while its host keeps running.
it("releases every closed MCP search owner without disabling a newer one", async () => {
	const closed = [];
	for (let i = 0; i < 4; i++) closed.push(...(await closePair()));
	// WeakRef targets are kept alive through the job that created the reference.
	await new Promise<void>((resolve) => setImmediate(resolve));
	setFlagsFromString("--expose-gc");
	runInNewContext("gc")();
	expect(closed.filter((ref) => ref.deref() !== undefined)).toHaveLength(0);
	expect(isMcpNativeToolSearchEnabled()).toBe(false);
});
