import type { EvalLanguage } from "../tool/types.ts";
import { jsMayWrite } from "./cell-may-write-js.ts";
import { pyMayWrite } from "./cell-may-write-py.ts";

/** A direct write or edit reports its own paths, so it needs no scan but still matters to a client stopping the cell. */
export function analyzeCellWrites(language: EvalLanguage, code: string, isolated: boolean) {
	let toolMayWrite = false;
	const needsWorkspaceScan = cellMayWrite(language, code, isolated, () => {
		toolMayWrite = true;
	});
	return { needsWorkspaceScan, mayWrite: needsWorkspaceScan || toolMayWrite };
}

/** The written-files decision. Keep looking after a self-reporting tool in case another operation needs a scan. */
export function cellMayWrite(
	language: EvalLanguage,
	code: string,
	isolated: boolean,
	onToolWrite?: () => void,
): boolean {
	const trimmed = code.trim();
	if (trimmed === "") return false;
	if (trimmed.startsWith("%")) return !/^%environment(?:\s|$)/u.test(trimmed);
	if (language === "js") return jsMayWrite(trimmed, isolated, onToolWrite);
	if (language === "py") return pyMayWrite(trimmed, isolated, onToolWrite);
	return true;
}
