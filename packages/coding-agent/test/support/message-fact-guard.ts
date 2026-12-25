import { isDeepStrictEqual } from "node:util";
import { afterEach, expect } from "vitest";
import { observeKeptFacts } from "../../src/core/message-facts.ts";

/**
 * Suite-wide guard for `src/core/message-facts.ts`: every kept fact a test's code is handed is compared with a fresh
 * reading of the message, so an in-place edit that skipped `messageEdited` fails the test that made it, wherever the
 * product catches errors on the way. A test file that counts how often text is read calls `observeKeptFacts(undefined)`.
 */
const undeclaredEdits: string[] = [];

/** Takes what the guard has recorded so far; for the test of the guard itself. */
export function takeUndeclaredEdits(): string[] {
	return undeclaredEdits.splice(0);
}

observeKeptFacts((kept, readAgain) => {
	const fresh = readAgain();
	if (isDeepStrictEqual(kept, fresh)) return;
	undeclaredEdits.push(
		`a message was edited in place without messageEdited(): kept ${JSON.stringify(kept)}, now ${JSON.stringify(fresh)}${new Error().stack?.slice(5)}`,
	);
});

afterEach(() => {
	expect(takeUndeclaredEdits()).toEqual([]);
});
