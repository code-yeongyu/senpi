import type { SettingsManager } from "./settings-manager.ts";

const managers = new WeakMap<object, SettingsManager>();

export function registerSessionSettingsManager(owner: object, manager: SettingsManager): void {
	managers.set(owner, manager);
}

export function sessionSettingsManagerOf(owner: object | undefined): SettingsManager | undefined {
	return owner === undefined ? undefined : managers.get(owner);
}
