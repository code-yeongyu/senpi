import { projectKernelPrelude } from "./extensions/kernel-prelude.ts";
import { normalizeToolExposure, type ToolInfo } from "./extensions/types.ts";
import type { ToolDefinitionEntry } from "./runtime/bootstrap.ts";

/** A refresh replaces a registry's map instead of changing it, so its projection is good for as long as the map is. */
const projections = new WeakMap<ReadonlyMap<string, ToolDefinitionEntry>, readonly ToolInfo[]>();

/**
 * What `pi.getAllTools()` reports for a registry: every tool projected, and those the armed eval-only routing
 * withholds from the model marked `evalOnly`. A session and a loopless runtime project it the same way.
 *
 * It is asked several times for every tool call, so a registry is projected once: `evalOnly` comes from the same
 * refresh as `definitions`, the frozen infos are shared, and only the array is the caller's own.
 */
export function toolInfosOf(
	definitions: ReadonlyMap<string, ToolDefinitionEntry>,
	evalOnly: () => ReadonlySet<string>,
): ToolInfo[] {
	let infos = projections.get(definitions);
	if (infos === undefined) {
		const withheld = evalOnly();
		infos = Array.from(definitions.values(), (entry) => {
			const info = toolInfoOf(entry);
			return Object.freeze(withheld.has(info.name) ? { ...info, evalOnly: true as const } : info);
		});
		projections.set(definitions, infos);
	}
	return [...infos];
}

function toolInfoOf({ definition, sourceInfo }: ToolDefinitionEntry): ToolInfo {
	return {
		name: definition.name,
		label: definition.label,
		description: definition.description,
		parameters: definition.parameters,
		promptGuidelines: definition.promptGuidelines,
		kernelPrelude: projectKernelPrelude(definition.name, definition.kernelPrelude),
		permissionParser: definition.permissionParser,
		// A tool's own row renderers, so a host that draws its calls elsewhere (an eval cell's nested calls) draws
		// them the way the tool's direct row does.
		...(definition.renderCall ? { renderCall: definition.renderCall } : {}),
		...(definition.renderResult ? { renderResult: definition.renderResult } : {}),
		...(definition.namespace ? { namespace: definition.namespace } : {}),
		...(definition.annotations ? { annotations: Object.freeze({ ...definition.annotations }) } : {}),
		sourceInfo,
		...normalizeToolExposure(definition),
	};
}
