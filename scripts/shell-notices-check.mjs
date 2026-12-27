#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

function dependencyClosure(metadata) {
	const packages = new Map(metadata.packages.map(pkg => [pkg.id, pkg]));
	const nodes = new Map(metadata.resolve.nodes.map(node => [node.id, node]));
	const roots = metadata.packages.filter(pkg => pkg.name === "omp-shell");
	if (roots.length !== 1) throw new Error("Expected one omp-shell package in cargo metadata");
	const ids = new Set([roots[0].id]);
	const crates = new Set();
	for (const id of ids) {
		const pkg = packages.get(id);
		const node = nodes.get(id);
		if (!pkg || !node) throw new Error(`Incomplete cargo metadata for ${id}`);
		crates.add(`${pkg.name} ${pkg.version}`);
		for (const dep of node.deps) {
			if (dep.dep_kinds.some(({ kind }) => kind === null || kind === "build")) ids.add(dep.pkg);
		}
	}
	return crates;
}

function cratesFromTree(text) {
	const crates = new Set();
	let hasRoot = false;
	for (const raw of text.replace(/^\uFEFF/, "").split(/\r?\n/)) {
		const line = raw.trim();
		if (!line || /^\[[a-z-]+-dependencies\]$/.test(line)) continue;
		const match = line.match(/^([A-Za-z0-9_-]+)\s+v([^\s(]+)(?:\s+\(.*\))?$/);
		if (!match) throw new Error(`Unrecognized cargo tree line: ${line}`);
		if (match[1] === "omp-shell") hasRoot = true;
		crates.add(`${match[1]} ${match[2]}`);
	}
	if (!hasRoot) throw new Error("Expected omp-shell package in cargo tree");
	return crates;
}

function main() {
	const { values } = parseArgs({
		options: {
			metadata: { type: "string" },
			tree: { type: "string" },
			notices: { type: "string" },
		},
	});
	if (!values.notices || Boolean(values.metadata) === Boolean(values.tree)) {
		throw new Error("Expected (--metadata <file> | --tree <file>) --notices <file>");
	}
	const crates = values.tree
		? cratesFromTree(readFileSync(values.tree, "utf8"))
		: dependencyClosure(JSON.parse(readFileSync(values.metadata, "utf8")));
	const notices = readFileSync(values.notices, "utf8");
	const credited = new Set([...notices.matchAll(/^Crate: ([^\r\n]+)$/gm)].map(match => match[1]));
	const missing = [...crates].filter(crate => !credited.has(crate)).sort();
	if (missing.length) throw new Error(`Missing third-party notices for: ${missing.join(", ")}`);
	console.log(`NOTICE_CHECK crates=${crates.size} missing=0`);
}

try {
	main();
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
