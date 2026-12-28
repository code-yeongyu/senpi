/**
 * Heap snapshot analyzer for V8-format `.heapsnapshot` files: what `Bun.generateHeapSnapshot("v8")`, the memory
 * report's `SENPI_MEMORY_REPORT_SNAPSHOT=v8` (or `=1`) and Chrome DevTools write.
 *
 *   bun scripts/heap-snapshot-analyze.ts <snapshot.heapsnapshot> [--top <n>] [--objects <n>]
 *     Per-constructor count, self size and retained size, then the largest objects by retained size, each with its
 *     retainer path from the GC root. Retained sizes come from the dominator tree, computed with the iterative
 *     Cooper-Harvey-Kennedy algorithm over every edge but weak ones (shortcut edges count from the root only, as in
 *     DevTools). A constructor's retained size counts each instance not dominated by another instance of it.
 *
 *   bun scripts/heap-snapshot-analyze.ts <before.heapsnapshot> <after.heapsnapshot> [--top <n>]
 *     Per-constructor count and self-size deltas from the first snapshot to the second, largest change first.
 *
 * Taking a snapshot:
 *   bun -e 'Bun.write("/tmp/a.heapsnapshot", Bun.generateHeapSnapshot("v8"))'
 *     one of a throwaway process, to try the analyzer.
 *   SENPI_MEMORY_REPORT=1 SENPI_MEMORY_REPORT_SNAPSHOT=v8 senpi ..., then `kill -USR2 <pid>`
 *     one of a running session, written beside its memory report (`<session>-artifacts/memory/`).
 *   bun --heap-prof-md <script>
 *     not a snapshot: a sampled allocation profile written as Markdown when the process exits. It answers what
 *     allocated (by stack), where a snapshot answers what is still retained; take both when growth needs both.
 */
import { readFileSync } from "node:fs";

interface HeapSnapshotFile {
	readonly snapshot: {
		readonly meta: {
			readonly node_fields: readonly string[];
			readonly node_types: readonly [readonly string[], ...unknown[]];
			readonly edge_fields: readonly string[];
			readonly edge_types: readonly [readonly string[], ...unknown[]];
		};
	};
	readonly nodes: readonly number[];
	readonly edges: readonly number[];
	readonly strings: readonly string[];
}

interface Graph {
	readonly path: string;
	readonly nodeCount: number;
	readonly nodes: readonly number[];
	readonly edges: readonly number[];
	readonly strings: readonly string[];
	readonly nodeTypes: readonly string[];
	readonly edgeTypes: readonly string[];
	readonly nodeFields: number;
	readonly edgeFields: number;
	readonly field: { type: number; name: number; id: number; selfSize: number; edgeCount: number };
	readonly edge: { type: number; name: number; to: number };
	/** Each node's first edge record; node `n`'s edges are records `firstEdge[n]` to `firstEdge[n + 1]`. */
	readonly firstEdge: Uint32Array;
	readonly weakEdgeType: number;
	readonly shortcutEdgeType: number;
}

const ROOT = 0;

function fieldIndex(fields: readonly string[], name: string): number {
	const index = fields.indexOf(name);
	if (index === -1) throw new Error(`snapshot meta has no "${name}" field`);
	return index;
}

function loadGraph(path: string): Graph {
	const file = JSON.parse(readFileSync(path, "utf8")) as HeapSnapshotFile;
	const meta = file.snapshot.meta;
	const nodeFields = meta.node_fields.length;
	const edgeFields = meta.edge_fields.length;
	const field = {
		type: fieldIndex(meta.node_fields, "type"),
		name: fieldIndex(meta.node_fields, "name"),
		id: fieldIndex(meta.node_fields, "id"),
		selfSize: fieldIndex(meta.node_fields, "self_size"),
		edgeCount: fieldIndex(meta.node_fields, "edge_count"),
	};
	const edge = {
		type: fieldIndex(meta.edge_fields, "type"),
		name: fieldIndex(meta.edge_fields, "name_or_index"),
		to: fieldIndex(meta.edge_fields, "to_node"),
	};
	const nodeCount = file.nodes.length / nodeFields;
	const firstEdge = new Uint32Array(nodeCount + 1);
	for (let node = 0; node < nodeCount; node++) {
		firstEdge[node + 1] = (firstEdge[node] ?? 0) + (file.nodes[node * nodeFields + field.edgeCount] ?? 0);
	}
	const edgeTypes = meta.edge_types[0];
	return {
		path,
		nodeCount,
		nodes: file.nodes,
		edges: file.edges,
		strings: file.strings,
		nodeTypes: meta.node_types[0],
		edgeTypes,
		nodeFields,
		edgeFields,
		field,
		edge,
		firstEdge,
		weakEdgeType: edgeTypes.indexOf("weak"),
		shortcutEdgeType: edgeTypes.indexOf("shortcut"),
	};
}

function nodeValue(graph: Graph, node: number, offset: number): number {
	return graph.nodes[node * graph.nodeFields + offset] ?? 0;
}

function edgeValue(graph: Graph, record: number, offset: number): number {
	return graph.edges[record * graph.edgeFields + offset] ?? 0;
}

/** `to_node` is an index into the nodes array, a multiple of the node field count. */
function edgeTarget(graph: Graph, record: number): number {
	return edgeValue(graph, record, graph.edge.to) / graph.nodeFields;
}

function retains(graph: Graph, from: number, record: number): boolean {
	const type = edgeValue(graph, record, graph.edge.type);
	return type !== graph.weakEdgeType && (type !== graph.shortcutEdgeType || from === ROOT);
}

function nodeType(graph: Graph, node: number): string {
	return graph.nodeTypes[nodeValue(graph, node, graph.field.type)] ?? "?";
}

function nodeName(graph: Graph, node: number): string {
	return graph.strings[nodeValue(graph, node, graph.field.name)] ?? "";
}

/** The constructor a node is grouped under, following DevTools' class names. */
function className(graph: Graph, node: number): string {
	const type = nodeType(graph, node);
	switch (type) {
		case "object":
		case "native":
			return nodeName(graph, node) || "(anonymous)";
		case "string":
		case "concatenated string":
		case "sliced string":
			return "(string)";
		case "hidden":
			return "(system)";
		case "synthetic":
			return nodeName(graph, node) || "(synthetic)";
		default:
			return `(${type})`;
	}
}

function edgeLabel(graph: Graph, record: number): string {
	const type = graph.edgeTypes[edgeValue(graph, record, graph.edge.type)] ?? "?";
	const name = edgeValue(graph, record, graph.edge.name);
	if (type === "element" || type === "hidden") return `[${name}]`;
	return [type === "property" ? "" : type, graph.strings[name] ?? String(name)].filter(Boolean).join(" ");
}

interface Dominators {
	/** Reachable nodes in DFS postorder: every node comes before the node that dominates it, the root last. */
	readonly postorder: Uint32Array;
	readonly reachable: number;
	readonly idom: Int32Array;
	readonly retained: Float64Array;
}

function postorderFromRoot(graph: Graph): { order: Uint32Array; rank: Int32Array; count: number } {
	const order = new Uint32Array(graph.nodeCount);
	const rank = new Int32Array(graph.nodeCount).fill(-1);
	const visited = new Uint8Array(graph.nodeCount);
	const stackNode = new Uint32Array(graph.nodeCount);
	const stackEdge = new Uint32Array(graph.nodeCount);
	let top = 0;
	let count = 0;
	visited[ROOT] = 1;
	stackNode[top] = ROOT;
	stackEdge[top] = graph.firstEdge[ROOT] ?? 0;
	top++;
	while (top > 0) {
		const node = stackNode[top - 1] ?? 0;
		const record = stackEdge[top - 1] ?? 0;
		if (record < (graph.firstEdge[node + 1] ?? 0)) {
			stackEdge[top - 1] = record + 1;
			if (!retains(graph, node, record)) continue;
			const target = edgeTarget(graph, record);
			if (visited[target] === 1) continue;
			visited[target] = 1;
			stackNode[top] = target;
			stackEdge[top] = graph.firstEdge[target] ?? 0;
			top++;
			continue;
		}
		rank[node] = count;
		order[count++] = node;
		top--;
	}
	return { order, rank, count };
}

/**
 * Immediate dominators by Cooper, Harvey and Kennedy, "A Simple, Fast Dominance Algorithm": iterate the nodes in
 * reverse postorder, intersecting the dominators of every processed predecessor, until nothing changes.
 */
function computeDominators(graph: Graph): Dominators {
	const { order, rank, count } = postorderFromRoot(graph);
	// Predecessors over retaining edges between reachable nodes, as compressed rows.
	const predecessorStart = new Uint32Array(graph.nodeCount + 1);
	for (let index = 0; index < count; index++) {
		const node = order[index] ?? 0;
		for (let record = graph.firstEdge[node] ?? 0; record < (graph.firstEdge[node + 1] ?? 0); record++) {
			if (!retains(graph, node, record)) continue;
			const target = edgeTarget(graph, record);
			predecessorStart[target + 1] = (predecessorStart[target + 1] ?? 0) + 1;
		}
	}
	for (let node = 0; node < graph.nodeCount; node++) {
		predecessorStart[node + 1] = (predecessorStart[node + 1] ?? 0) + (predecessorStart[node] ?? 0);
	}
	const predecessors = new Uint32Array(predecessorStart[graph.nodeCount] ?? 0);
	const filled = new Uint32Array(graph.nodeCount);
	for (let index = 0; index < count; index++) {
		const node = order[index] ?? 0;
		for (let record = graph.firstEdge[node] ?? 0; record < (graph.firstEdge[node + 1] ?? 0); record++) {
			if (!retains(graph, node, record)) continue;
			const target = edgeTarget(graph, record);
			predecessors[(predecessorStart[target] ?? 0) + (filled[target] ?? 0)] = node;
			filled[target] = (filled[target] ?? 0) + 1;
		}
	}

	const idom = new Int32Array(graph.nodeCount).fill(-1);
	idom[ROOT] = ROOT;
	const intersect = (left: number, right: number): number => {
		let a = left;
		let b = right;
		while (a !== b) {
			while ((rank[a] ?? 0) < (rank[b] ?? 0)) a = idom[a] ?? ROOT;
			while ((rank[b] ?? 0) < (rank[a] ?? 0)) b = idom[b] ?? ROOT;
		}
		return a;
	};
	let changed = true;
	while (changed) {
		changed = false;
		// order[count - 1] is the root.
		for (let index = count - 2; index >= 0; index--) {
			const node = order[index] ?? 0;
			let dominator = -1;
			for (let slot = predecessorStart[node] ?? 0; slot < (predecessorStart[node + 1] ?? 0); slot++) {
				const predecessor = predecessors[slot] ?? 0;
				if ((idom[predecessor] ?? -1) === -1) continue;
				dominator = dominator === -1 ? predecessor : intersect(predecessor, dominator);
			}
			if (dominator !== -1 && idom[node] !== dominator) {
				idom[node] = dominator;
				changed = true;
			}
		}
	}

	// A node's dominator comes after it in postorder, so one pass adds every subtree before its dominator reads it.
	const retained = new Float64Array(graph.nodeCount);
	for (let index = 0; index < count; index++) {
		const node = order[index] ?? 0;
		retained[node] = (retained[node] ?? 0) + nodeValue(graph, node, graph.field.selfSize);
		if (node !== ROOT) {
			const dominator = idom[node] ?? ROOT;
			retained[dominator] = (retained[dominator] ?? 0) + (retained[node] ?? 0);
		}
	}
	return { postorder: order.subarray(0, count), reachable: count, idom, retained };
}

interface ClassRow {
	name: string;
	count: number;
	selfSize: number;
	retainedSize: number;
}

/**
 * Per-constructor figures over the reachable nodes. A constructor's retained size sums its instances that no other
 * instance of it dominates, found by walking the dominator tree with one active-ancestor count per constructor.
 */
function classRows(graph: Graph, dominators: Dominators): ClassRow[] {
	const ids = new Map<string, number>();
	const rows: ClassRow[] = [];
	const classOf = new Int32Array(graph.nodeCount).fill(-1);
	for (const node of dominators.postorder) {
		if (node === ROOT || nodeType(graph, node) === "synthetic") continue;
		const name = className(graph, node);
		let id = ids.get(name);
		if (id === undefined) {
			id = rows.length;
			ids.set(name, id);
			rows.push({ name, count: 0, selfSize: 0, retainedSize: 0 });
		}
		classOf[node] = id;
		const row = rows[id];
		if (row === undefined) continue;
		row.count++;
		row.selfSize += nodeValue(graph, node, graph.field.selfSize);
	}

	const childStart = new Uint32Array(graph.nodeCount + 1);
	for (const node of dominators.postorder) {
		if (node === ROOT) continue;
		const dominator = dominators.idom[node] ?? ROOT;
		childStart[dominator + 1] = (childStart[dominator + 1] ?? 0) + 1;
	}
	for (let node = 0; node < graph.nodeCount; node++) {
		childStart[node + 1] = (childStart[node + 1] ?? 0) + (childStart[node] ?? 0);
	}
	const children = new Uint32Array(childStart[graph.nodeCount] ?? 0);
	const filled = new Uint32Array(graph.nodeCount);
	for (const node of dominators.postorder) {
		if (node === ROOT) continue;
		const dominator = dominators.idom[node] ?? ROOT;
		children[(childStart[dominator] ?? 0) + (filled[dominator] ?? 0)] = node;
		filled[dominator] = (filled[dominator] ?? 0) + 1;
	}

	const active = new Int32Array(rows.length);
	const stackNode = new Uint32Array(dominators.reachable);
	const stackChild = new Uint32Array(dominators.reachable);
	let top = 0;
	stackNode[top] = ROOT;
	stackChild[top] = childStart[ROOT] ?? 0;
	top++;
	while (top > 0) {
		const node = stackNode[top - 1] ?? 0;
		const slot = stackChild[top - 1] ?? 0;
		if (slot < (childStart[node + 1] ?? 0)) {
			stackChild[top - 1] = slot + 1;
			const child = children[slot] ?? 0;
			const id = classOf[child] ?? -1;
			if (id !== -1) {
				const row = rows[id];
				if (row !== undefined && (active[id] ?? 0) === 0) row.retainedSize += dominators.retained[child] ?? 0;
				active[id] = (active[id] ?? 0) + 1;
			}
			stackNode[top] = child;
			stackChild[top] = childStart[child] ?? 0;
			top++;
			continue;
		}
		const id = classOf[node] ?? -1;
		if (id !== -1) active[id] = (active[id] ?? 0) - 1;
		top--;
	}
	return rows;
}

/** Shortest retainer path to every reachable node, by a BFS from the root over retaining edges. */
function retainerParents(graph: Graph): { parent: Int32Array; parentEdge: Int32Array } {
	const parent = new Int32Array(graph.nodeCount).fill(-1);
	const parentEdge = new Int32Array(graph.nodeCount).fill(-1);
	const queue = new Uint32Array(graph.nodeCount);
	let head = 0;
	let tail = 0;
	parent[ROOT] = ROOT;
	queue[tail++] = ROOT;
	while (head < tail) {
		const node = queue[head++] ?? 0;
		for (let record = graph.firstEdge[node] ?? 0; record < (graph.firstEdge[node + 1] ?? 0); record++) {
			if (!retains(graph, node, record)) continue;
			const target = edgeTarget(graph, record);
			if ((parent[target] ?? -1) !== -1) continue;
			parent[target] = node;
			parentEdge[target] = record;
			queue[tail++] = target;
		}
	}
	return { parent, parentEdge };
}

const MAX_PATH_STEPS = 12;

function retainerPath(graph: Graph, parents: { parent: Int32Array; parentEdge: Int32Array }, node: number): string {
	const steps: string[] = [];
	let current = node;
	while (current !== ROOT) {
		const record = parents.parentEdge[current] ?? -1;
		if (record === -1) return "(unreachable from the root)";
		steps.push(`-${edgeLabel(graph, record)}-> ${className(graph, current)} @${nodeValue(graph, current, graph.field.id)}`);
		current = parents.parent[current] ?? ROOT;
	}
	steps.reverse();
	const shown =
		steps.length > MAX_PATH_STEPS
			? [...steps.slice(0, 3), `... ${steps.length - MAX_PATH_STEPS + 3} steps ...`, ...steps.slice(-(MAX_PATH_STEPS - 3))]
			: steps;
	return ["(root)", ...shown].join(" ");
}

function formatBytes(bytes: number): string {
	const sign = bytes < 0 ? "-" : "";
	const size = Math.abs(bytes);
	if (size < 1024) return `${sign}${size} B`;
	if (size < 1024 * 1024) return `${sign}${(size / 1024).toFixed(1)} KiB`;
	if (size < 1024 * 1024 * 1024) return `${sign}${(size / 1024 / 1024).toFixed(1)} MiB`;
	return `${sign}${(size / 1024 / 1024 / 1024).toFixed(2)} GiB`;
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
	const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => row[column]?.length ?? 0)));
	const line = (cells: readonly string[]): string =>
		cells.map((cell, column) => (column === 0 ? cell.padEnd(widths[column] ?? 0) : cell.padStart(widths[column] ?? 0))).join("  ");
	return [line(header), ...rows.map(line)].join("\n");
}

function analyzeOne(path: string, top: number, objects: number): void {
	const graph = loadGraph(path);
	const dominators = computeDominators(graph);
	const rows = classRows(graph, dominators).sort((a, b) => b.retainedSize - a.retainedSize);
	let totalSelf = 0;
	for (let node = 0; node < graph.nodeCount; node++) totalSelf += nodeValue(graph, node, graph.field.selfSize);
	console.log(
		`${path}: ${graph.nodeCount} nodes, ${graph.edges.length / graph.edgeFields} edges, ${dominators.reachable} reachable, self ${formatBytes(totalSelf)}, retained by the root ${formatBytes(dominators.retained[ROOT] ?? 0)}`,
	);
	console.log("");
	console.log(
		table(
			["constructor", "count", "self", "retained"],
			rows.slice(0, top).map((row) => [row.name, String(row.count), formatBytes(row.selfSize), formatBytes(row.retainedSize)]),
		),
	);

	const largest: number[] = [];
	for (const node of dominators.postorder) {
		if (node === ROOT || nodeType(graph, node) === "synthetic") continue;
		largest.push(node);
		if (largest.length > objects * 4) {
			largest.sort((a, b) => (dominators.retained[b] ?? 0) - (dominators.retained[a] ?? 0));
			largest.length = objects;
		}
	}
	largest.sort((a, b) => (dominators.retained[b] ?? 0) - (dominators.retained[a] ?? 0));
	const parents = retainerParents(graph);
	console.log("");
	console.log(`Largest ${Math.min(objects, largest.length)} objects by retained size:`);
	for (const [rankIndex, node] of largest.slice(0, objects).entries()) {
		console.log(
			`${rankIndex + 1}. ${className(graph, node)} @${nodeValue(graph, node, graph.field.id)}  self ${formatBytes(nodeValue(graph, node, graph.field.selfSize))}  retained ${formatBytes(dominators.retained[node] ?? 0)}`,
		);
		console.log(`   ${retainerPath(graph, parents, node)}`);
	}
}

function classTotals(graph: Graph): Map<string, { count: number; selfSize: number }> {
	const totals = new Map<string, { count: number; selfSize: number }>();
	for (let node = 0; node < graph.nodeCount; node++) {
		if (node === ROOT || nodeType(graph, node) === "synthetic") continue;
		const name = className(graph, node);
		const total = totals.get(name) ?? { count: 0, selfSize: 0 };
		total.count++;
		total.selfSize += nodeValue(graph, node, graph.field.selfSize);
		totals.set(name, total);
	}
	return totals;
}

function analyzeDiff(beforePath: string, afterPath: string, top: number): void {
	const before = classTotals(loadGraph(beforePath));
	const after = classTotals(loadGraph(afterPath));
	const names = new Set([...before.keys(), ...after.keys()]);
	const rows = [...names]
		.map((name) => {
			const was = before.get(name) ?? { count: 0, selfSize: 0 };
			const now = after.get(name) ?? { count: 0, selfSize: 0 };
			return { name, count: now.count - was.count, selfSize: now.selfSize - was.selfSize, now };
		})
		.filter((row) => row.count !== 0 || row.selfSize !== 0)
		.sort((a, b) => Math.abs(b.selfSize) - Math.abs(a.selfSize));
	const signed = (value: number): string => (value > 0 ? `+${value}` : String(value));
	console.log(`${beforePath} -> ${afterPath}: ${rows.length} constructors changed`);
	console.log("");
	console.log(
		table(
			["constructor", "count delta", "self delta", "count after", "self after"],
			rows
				.slice(0, top)
				.map((row) => [
					row.name,
					signed(row.count),
					row.selfSize > 0 ? `+${formatBytes(row.selfSize)}` : formatBytes(row.selfSize),
					String(row.now.count),
					formatBytes(row.now.selfSize),
				]),
		),
	);
}

function main(argv: readonly string[]): number {
	const files: string[] = [];
	let top = 30;
	let objects = 10;
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index] ?? "";
		if (arg === "--top" || arg === "--objects") {
			const value = Number(argv[++index]);
			if (!Number.isInteger(value) || value <= 0) {
				console.error(`${arg} needs a positive integer`);
				return 2;
			}
			if (arg === "--top") top = value;
			else objects = value;
		} else {
			files.push(arg);
		}
	}
	const [first, second] = files;
	if (first === undefined || files.length > 2) {
		console.error(
			"usage: bun scripts/heap-snapshot-analyze.ts <snapshot.heapsnapshot> [--top <n>] [--objects <n>]\n" +
				"       bun scripts/heap-snapshot-analyze.ts <before.heapsnapshot> <after.heapsnapshot> [--top <n>]",
		);
		return 2;
	}
	if (second === undefined) analyzeOne(first, top, objects);
	else analyzeDiff(first, second, top);
	return 0;
}

process.exitCode = main(process.argv.slice(2));
