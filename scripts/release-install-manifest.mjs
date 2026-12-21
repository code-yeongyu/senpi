#!/usr/bin/env node

import { prepareSenpiPublishManifest, rewriteOwnedRegistryAliases } from "./prepare-senpi-publish-manifest.mjs";
import { rewritePublishManifest } from "./publish-manifest.mjs";
import { registryPackageNames } from "./registry-packages.mjs";
import { BUNDLED_INTERNAL_WORKSPACES } from "./release-packages.mjs";

// Keep the import path in node_modules, but fetch the package under the identity npm publishes.
// Walk only the staged edges: vendored code is in the CLI tarball, not a registry dependency.
export function releaseInstallManifest({ lockPath, packageJson }) {
	if (BUNDLED_INTERNAL_WORKSPACES.includes(`${lockPath}/package.json`)) return packageJson;
	const name = registryPackageNames.get(packageJson.name);
	if (!name) throw new Error(`Installer references an unpublished workspace: ${packageJson.name}`);
	const manifest = structuredClone(packageJson);
	rewritePublishManifest(manifest, { directory: lockPath, name });
	return name === "@code-yeongyu/senpi" ? prepareSenpiPublishManifest(manifest) : rewriteOwnedRegistryAliases(manifest);
}
