import { readFileSync } from "node:fs";

/** Reached only as the default of a parameter in session-path-blocking-fixture.ts, which is the root of the audit. */
export function fixtureDefaultRead(path: string): string {
	return readFileSync(path, "utf-8");
}
