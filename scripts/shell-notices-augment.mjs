#!/usr/bin/env node
import { readFileSync, appendFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

function augment(metadataPath, noticesPath) {
 const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
 const credited = new Set([...readFileSync(noticesPath, "utf8").matchAll(/^Crate: ([^\r\n]+)$/gm)].map(m => m[1]));
 const byId = new Map(metadata.packages.map(p => [p.id, p]));
 const nodes = new Map(metadata.resolve.nodes.map(n => [n.id, n]));
 const root = metadata.packages.find(p => p.name === "omp-shell");
 if (!root) throw new Error("Expected one omp-shell package in cargo metadata");
 const ids = new Set([root.id]);
 for (const id of ids) {
  const node = nodes.get(id); if (!node) throw new Error(`Incomplete cargo metadata for ${id}`);
  for (const dep of node.deps) if (dep.dep_kinds.some(({ kind }) => kind === null || kind === "build")) ids.add(dep.pkg);
 }
 const missing = [...ids].map(id => byId.get(id)).filter(Boolean).filter(p => !credited.has(`${p.name} ${p.version}`));
 for (const pkg of missing) {
  const dir = dirname(pkg.manifest_path);
  const files = readdirSync(dir).filter(name => /^(LICENSE|LICENCE|COPYING)([-_.].*)?$/i.test(name)).sort();
  let text;
  if (files.length) text = files.map(f => readFileSync(join(dir, f), "utf8")).join("\n\n");
  else {
   const id = (pkg.license ?? "").match(/Apache-2\.0|MIT|BSD-3-Clause|BSD-2-Clause|ISC|Unicode-3\.0|Zlib/)?.[0];
   const sections = readFileSync(noticesPath, "utf8").split(/^## /m).slice(1);
   const section = sections.find(s => id === "MIT" ? s.startsWith("MIT License") : id === "Apache-2.0" ? s.startsWith("Apache License") : id === "BSD-3-Clause" ? s.startsWith("BSD 3-Clause") : id === "BSD-2-Clause" ? s.startsWith("BSD 2-Clause") : id === "ISC" ? s.startsWith("ISC License") : id === "Zlib" ? s.startsWith("zlib License") : false);
   if (!section) throw new Error(`No license text found for ${pkg.name} ${pkg.version}`);
   text = section.replace(/^.*?\n/, "");
  }
  appendFileSync(noticesPath, `\n## ${pkg.name} ${pkg.version} (${pkg.license ?? "license"})\nCrate: ${pkg.name} ${pkg.version}\n\n${text}\n`);
 }
 return missing.length;
}
if (import.meta.url === `file://${process.argv[1]}`) {
 const { values } = parseArgs({ options: { metadata: { type: "string" }, notices: { type: "string" } } });
 if (!values.metadata || !values.notices) throw new Error("Expected --metadata <file> --notices <file>");
 console.log(`NOTICE_AUGMENT crates=${augment(values.metadata, values.notices)}`);
}
export { augment };
