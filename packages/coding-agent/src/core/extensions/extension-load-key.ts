import type { ExtensionAPI, ExtensionRuntimeState, ToolSearchCatalogEntry } from "./types.ts";

const loadKeys = new WeakMap<object, object>();

export function recordExtensionLoadKey(api: ExtensionAPI, load: object): void {
	loadKeys.set(api, load);
}

/** The opaque identity of the extension load that created `api`; the host keys the same load by its runtime. */
export function extensionLoadKey(api: object): object | undefined {
	return loadKeys.get(api);
}

/** Bind the read-only `tool_search` catalog reader onto the runtime owned by the extension load of `api`. */
export function bindToolSearchCatalogForExtensionLoad(
	api: object,
	readCatalog: () => readonly ToolSearchCatalogEntry[],
): void {
	const load = loadKeys.get(api);
	if (load === undefined) return;
	(load as Pick<ExtensionRuntimeState, "getToolSearchCatalog">).getToolSearchCatalog = readCatalog;
}
