import { existsSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { dependencyFileExclusions } from "./dependency-files.ts";
import { copyFiles, createSnapshotFileCopier, type SnapshotFileCopier } from "./file-copier.ts";
import { RUNTIME_SNAPSHOT_MARKER, type RuntimeSnapshotMarker } from "./marker.ts";
import { planPackageRoot } from "./package-files.ts";
import { type FilePairs, planTree } from "./tree.ts";

export interface RuntimeManifest {
	readonly buildId: string;
	readonly externals: readonly string[];
}

class RuntimeSnapshotLayoutError extends Error {
	readonly packageName: string;

	constructor(packageName: string) {
		super(`runtime snapshot resolves ${packageName} differently from the install`);
		this.packageName = packageName;
	}
}

export const STAGING_PREFIX = ".tmp-";

/** The node_modules directories Node's resolver walks from `dir`, nearest first. */
function moduleDirectoriesFrom(dir: string): string[] {
	const directories: string[] = [];
	for (let current = dir; ; current = dirname(current)) {
		if (basename(current) !== "node_modules") {
			const candidate = join(current, "node_modules");
			if (existsSync(candidate)) directories.push(candidate);
		}
		if (dirname(current) === current) return directories;
	}
}

function findPackage(modules: readonly string[], packageName: string): string | undefined {
	for (const directory of modules) {
		const root = join(directory, packageName);
		if (existsSync(join(root, "package.json"))) return root;
	}
	return undefined;
}

function packageRootFrom(modules: readonly string[], packageName: string): string | undefined {
	const root = findPackage(modules, packageName);
	return root === undefined ? undefined : realpathSync(root);
}

function dependencyNames(manifest: unknown): string[] {
	if (typeof manifest !== "object" || manifest === null) return [];
	const names = new Set<string>();
	for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
		const block = (manifest as Record<string, unknown>)[field];
		if (typeof block === "object" && block !== null) for (const name of Object.keys(block)) names.add(name);
	}
	return [...names];
}

interface InstalledPackage {
	readonly manifest: unknown;
	readonly dependencies: ReadonlyMap<string, string | undefined>;
}

/** Resolve each package from its own directory. The same name can refer to different versions. */
function readPackage(dir: string, search?: readonly string[]): InstalledPackage {
	const manifest: unknown = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
	const dependencies = new Map<string, string | undefined>();
	const names = dependencyNames(manifest);
	if (names.length > 0) {
		const modules = search ?? moduleDirectoriesFrom(dir);
		for (const name of names) dependencies.set(name, packageRootFrom(modules, name));
	}
	return { manifest, dependencies };
}

function closureNames(
	self: string,
	extra: readonly string[],
	installed: (dir: string) => InstalledPackage,
): Set<string> {
	const names = new Set(extra);
	const visited = new Set<string>();
	const pending = [self];
	for (let dir = pending.pop(); dir !== undefined; dir = pending.pop()) {
		if (visited.has(dir)) continue;
		visited.add(dir);
		for (const [name, root] of installed(dir).dependencies) {
			names.add(name);
			if (root !== undefined && !visited.has(root)) pending.push(root);
		}
	}
	return names;
}

/**
 * The snapshot's own `node_modules`: a copy of every package the install's dependency graph
 * reaches, placed so each one resolves its dependencies to copies of exactly the packages the
 * install resolves them to. Each name first goes where the package itself would find it (the
 * nearest copy, nested or hoisted); a package that needs another copy of a name gets it nested
 * under itself. Returns the snapshot path of each placed package and the install copy it holds.
 */
function planSnapshot(
	packageDir: string,
	snapshotRoot: string,
	externals: readonly string[],
	files: FilePairs,
): Map<string, string> {
	const self = realpathSync(packageDir);
	// Share discovery, filtering and placement only within this synchronous plan. Manifest-only
	// externals can bring in additional packages that weren't reachable during discovery.
	const modules = moduleDirectoriesFrom(packageDir);
	const packages = new Map<string, InstalledPackage>();
	const installed = (dir: string): InstalledPackage => {
		let pkg = packages.get(dir);
		if (!pkg) {
			pkg = readPackage(dir, dir === packageDir ? modules : undefined);
			packages.set(dir, pkg);
		}
		return pkg;
	};
	const root = installed(self);
	planPackageRoot(self, snapshotRoot, files, root.manifest);
	const placed = new Map<string, string>();
	const pending: { readonly installDir: string; readonly snapshotDir: string }[] = [];
	const place = (installDir: string, snapshotDir: string): void => {
		const excluded = dependencyFileExclusions(installDir, installed(installDir).manifest);
		planTree(installDir, snapshotDir, files, true, new Set(), excluded);
		placed.set(snapshotDir, installDir);
		pending.push({ installDir, snapshotDir });
	};
	const resolvePlaced = (from: string, name: string): string | undefined => {
		for (let dir = from; ; dir = dirname(dir)) {
			if (basename(dir) !== "node_modules") {
				const found = placed.get(join(dir, "node_modules", name));
				if (found !== undefined) return found;
			}
			if (dir === snapshotRoot || dirname(dir) === dir) return undefined;
		}
	};
	// Top-level placement follows the path used to enter the install, which may be a symlink.
	for (const name of closureNames(self, externals, installed)) {
		const source =
			packageDir === self && root.dependencies.has(name)
				? root.dependencies.get(name)
				: packageRootFrom(modules, name);
		if (source !== undefined && source !== self) place(source, join(snapshotRoot, "node_modules", name));
	}
	for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
		for (const [name, expected] of installed(next.installDir).dependencies) {
			if (expected === undefined || expected === self) continue;
			if (resolvePlaced(next.snapshotDir, name) !== expected) {
				place(expected, join(next.snapshotDir, "node_modules", name));
			}
		}
	}
	return placed;
}

/** Each external the bundle imports must resolve, from the snapshot's bundle, to the snapshot's copy of the install's package. */
function verifyExternals(
	packageDir: string,
	snapshotBundleDir: string,
	externals: readonly string[],
	placed: ReadonlyMap<string, string>,
): void {
	// The asynchronous copy may have raced a reinstall. Observe both trees again.
	const installModules = moduleDirectoriesFrom(packageDir);
	const snapshotModules = moduleDirectoriesFrom(snapshotBundleDir);
	for (const name of externals) {
		const expected = packageRootFrom(installModules, name);
		if (expected === undefined) continue;
		const found = findPackage(snapshotModules, name);
		if (found === undefined || placed.get(found) !== expected) throw new RuntimeSnapshotLayoutError(name);
	}
}

/**
 * Builds `target` as a copy of the package that no reinstall can touch: the package itself and
 * every package its dependency graph reaches, with nothing linked back to the install, so an
 * upgrade that deletes, rewrites or re-lays-out the install (bundledDependencies on or off) never
 * changes what a running session loads (#2408). Built beside the target and renamed into place,
 * so a crash never leaves a half-built snapshot under its name.
 */
export async function materializeRuntimeSnapshot(
	packageDir: string,
	target: string,
	manifest: RuntimeManifest,
	copier: SnapshotFileCopier = createSnapshotFileCopier(),
	sharedHome?: string,
): Promise<void> {
	const staging = join(dirname(target), `${STAGING_PREFIX}${basename(target)}-${process.pid}`);
	rmSync(staging, { recursive: true, force: true });
	try {
		const files: FilePairs = [];
		const placed = planSnapshot(packageDir, staging, manifest.externals, files);
		await copyFiles(files, copier);
		verifyExternals(packageDir, join(staging, "dist", "bundle", "chunks"), manifest.externals, placed);
		const marker: RuntimeSnapshotMarker = {
			buildId: manifest.buildId,
			installPackageDir: realpathSync(packageDir),
			sharedHome,
		};
		writeFileSync(join(staging, RUNTIME_SNAPSHOT_MARKER), `${JSON.stringify(marker)}\n`);
		rmSync(target, { recursive: true, force: true });
		renameSync(staging, target);
	} catch (error) {
		rmSync(staging, { recursive: true, force: true });
		throw error;
	}
}
