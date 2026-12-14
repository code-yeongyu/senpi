/**
 * The footprint by VM region type, from `vmmap -summary` (darwin, behind `SENPI_MEMORY_REPORT_REGIONS=1`): where the
 * memory the JavaScript heap figure does not explain sits (malloc zones, JIT code, mapped files).
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";

export interface FootprintRegion {
	readonly name: string;
	readonly dirtyBytes: number;
	readonly swappedBytes: number;
	readonly residentBytes: number;
	readonly virtualBytes: number;
	readonly regionCount: number;
}

export interface FootprintRegions {
	/** `Physical footprint` as vmmap states it. */
	readonly footprintBytes?: number;
	/** Region types by dirty plus swapped bytes, largest first. */
	readonly top: readonly FootprintRegion[];
}

export type FootprintRegionsReading = FootprintRegions | { readonly error: string };

const TOP_REGIONS = 12;
const VMMAP_TIMEOUT_MS = 60_000;
const VMMAP_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

const runFile = promisify(execFile);

export async function readFootprintRegions(pid: number = process.pid): Promise<FootprintRegionsReading> {
	try {
		const { stdout } = await runFile("vmmap", ["-summary", String(pid)], {
			timeout: VMMAP_TIMEOUT_MS,
			maxBuffer: VMMAP_MAX_OUTPUT_BYTES,
		});
		return parseVmmapSummary(stdout);
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

// vmmap prints sizes as `328`, `16K` or `64.0M`: binary units, plain bytes without one.
const SIZE = /^(\d+(?:\.\d+)?)([KMGTP]?)$/;
const UNIT_BYTES: Readonly<Record<string, number>> = {
	K: 1024,
	M: 1024 ** 2,
	G: 1024 ** 3,
	T: 1024 ** 4,
	P: 1024 ** 5,
};

function sizeBytes(token: string): number | undefined {
	const match = SIZE.exec(token);
	if (match === null) return undefined;
	return Math.round(Number(match[1]) * (UNIT_BYTES[match[2] ?? ""] ?? 1));
}

/**
 * Parses the REGION TYPE table of `vmmap -summary`. The header line above `REGION TYPE` names the columns (VIRTUAL
 * RESIDENT DIRTY SWAPPED ... REGION); each row is a region name of any number of words, one value per column, and an
 * optional note such as `see MALLOC ZONE table below`.
 */
export function parseVmmapSummary(text: string): FootprintRegions {
	const footprint = /^Physical footprint:\s+(\S+)/m.exec(text)?.[1];
	const footprintBytes = footprint === undefined ? undefined : sizeBytes(footprint);
	const reading = (top: FootprintRegion[]): FootprintRegions => ({
		...(footprintBytes === undefined ? {} : { footprintBytes }),
		top,
	});
	const lines = text.split("\n");
	const header = lines.findIndex((line) => line.startsWith("REGION TYPE"));
	const columns = header < 1 ? [] : (lines[header - 1]?.trim().split(/\s+/) ?? []);
	if (columns.length === 0) return reading([]);
	const regions: FootprintRegion[] = [];
	// The rows sit between the `=====` rule under the header and the next rule, above TOTAL.
	for (const line of lines.slice(header + 2)) {
		if (line.startsWith("=")) break;
		const row = parseRow(line.trim().split(/\s+/), columns.length);
		if (row === undefined) continue;
		const value = (name: string): number => row.values[columns.indexOf(name)] ?? 0;
		regions.push({
			name: row.name,
			dirtyBytes: value("DIRTY"),
			swappedBytes: value("SWAPPED"),
			residentBytes: value("RESIDENT"),
			virtualBytes: value("VIRTUAL"),
			regionCount: value("REGION"),
		});
	}
	const held = (region: FootprintRegion): number => region.dirtyBytes + region.swappedBytes;
	return reading(
		regions
			.filter((region) => held(region) > 0)
			.sort((a, b) => held(b) - held(a))
			.slice(0, TOP_REGIONS),
	);
}

/** The last `count` size tokens of a row and the name before them, skipping any note after the values. */
function parseRow(tokens: readonly string[], count: number): { name: string; values: number[] } | undefined {
	for (let end = tokens.length; end - count >= 1; end--) {
		const values = tokens.slice(end - count, end).map(sizeBytes);
		if (values.every((value): value is number => value !== undefined)) {
			return { name: tokens.slice(0, end - count).join(" "), values };
		}
	}
	return undefined;
}
