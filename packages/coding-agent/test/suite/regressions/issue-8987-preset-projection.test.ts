import { expect, it, vi } from "vitest";
import { resolvePermissionPreset } from "../../../src/core/extensions/builtin/permission-system/settings.ts";
import { permissionModeOf } from "../../../src/core/permission-mode.ts";
import { InMemorySettingsStorage, SettingsManager } from "../../../src/core/settings-manager.ts";

function settings(global: unknown, project: unknown) {
	const storage = new InMemorySettingsStorage();
	const rules = { read: { "/example/**": "ask" } };
	storage.withLock("global", () => JSON.stringify({ permissionPreset: global, permission: rules }));
	storage.withLock("project", () => JSON.stringify({ permissionPreset: project, permission: rules }));
	const manager = SettingsManager.fromStorage(storage);
	const flags = new Map<string, string>();
	const session = { settingsManager: manager, sessionManager: {}, extensionRunner: { getFlagValues: () => flags } };
	return { storage, manager, flags, mode: () => permissionModeOf(session) };
}

// senpi#8987: the wire projection needs two preset values. Rules in either layer can be large.
it("reports the current preset without cloning either layer's rule table", () => {
	const { manager, mode } = settings("workspace", "full-access");
	const clone = vi.spyOn(globalThis, "structuredClone");
	try {
		const untrusted = mode();
		manager.setProjectTrusted(true);
		clone.mockClear();
		const trusted = mode();
		expect(untrusted.permissionPreset).toBe("workspace");
		expect(trusted.effectivePermissionPreset).toBe("full-access");
		expect(
			clone.mock.calls.filter(([value]) => typeof value === "object" && value !== null && "permission" in value),
		).toHaveLength(0);
	} finally {
		clone.mockRestore();
	}
});

it("reads through reload, CLI override and trust withdrawal without holding a previous answer", async () => {
	const { manager, storage, flags, mode } = settings("read-only", "full-access");
	manager.setProjectTrusted(true);
	expect(mode().permissionPreset).toBe("full-access");
	storage.withLock("project", () => JSON.stringify({ permissionPreset: "workspace" }));
	await manager.reload();
	expect(mode().permissionPreset).toBe("workspace");
	flags.set("permission-preset", "ask");
	expect(mode().permissionPreset).toBe("ask");
	flags.clear();
	manager.setProjectTrusted(false);
	expect(mode().permissionPreset).toBe("read-only");
	storage.withLock("global", () => JSON.stringify({ permissionPreset: "accept-edits" }));
	await manager.reload();
	expect(mode().permissionPreset).toBe("accept-edits");
});

it("rejects an invalid project value before an invalid global value, even with an override", () => {
	const { manager, flags, mode } = settings("invalid", { preset: "workspace" });
	flags.set("permission-preset", "ask");
	expect(() => resolvePermissionPreset(manager, "ask")).toThrow(
		'Invalid project permissionPreset {"preset":"workspace"}. Expected a string.',
	);
	expect(mode()).toEqual({
		permissionPreset: "ask",
		permissionPresetSource: "host_default",
		permissionPresetStatus: "invalid",
		effectivePermissionPreset: null,
	});
	manager.setProjectTrusted(false);
	expect(() => resolvePermissionPreset(manager, "ask")).toThrow(/Invalid global permissionPreset "invalid"/);
});

it("keeps malformed values isolated from callers of the narrow reader", () => {
	const { manager } = settings(["ask"], { preset: "workspace" });
	const global = manager.getRawPermissionPreset("global");
	const project = manager.getRawPermissionPreset("project");
	if (!Array.isArray(global) || typeof project !== "object" || project === null || !("preset" in project)) {
		throw new Error("The original malformed settings must reach preset validation");
	}
	global.push("other");
	project.preset = "other";
	expect(manager.getRawPermissionPreset("global")).toEqual(["ask"]);
	expect(manager.getRawPermissionPreset("project")).toEqual({ preset: "workspace" });
});
