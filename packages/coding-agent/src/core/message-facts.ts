/**
 * Facts about a message: values derived from its text, computed once per message object (senpi#9703).
 *
 * A message in a session does not change, so a fact holds for as long as its message object lives. The few places that
 * do edit one in place say so with `messageEdited`, once, right after the edit; everything known about that message is
 * then read again. The test suite watches with `observeKeptFacts` and compares every fact handed out with a fresh
 * reading, so an edit that is not declared fails the test that made it.
 */

const facts: { delete(message: object): boolean }[] = [];

type KeptFactObserver = (kept: unknown, readAgain: () => unknown) => void;
let observer: KeptFactObserver | undefined;

/** Shows `observe` every fact handed out without a reading; `undefined` stops it. */
export function observeKeptFacts(observe: KeptFactObserver | undefined): void {
	observer = observe;
}

/** `read`, computed once per message. `read` may use the message's own fields only. */
export function messageFact<M extends object, T extends NonNullable<unknown>>(
	read: (message: M) => T,
): (message: M) => T {
	const known = new WeakMap<M, T>();
	facts.push(known);
	return (message) => {
		const fact = known.get(message);
		if (fact !== undefined) {
			observer?.(fact, () => read(message));
			return fact;
		}
		const fresh = read(message);
		known.set(message, fresh);
		return fresh;
	};
}

/** `message`, or anything nested in it, was edited in place: what was known about it no longer holds. */
export function messageEdited(message: object): void {
	for (const fact of facts) fact.delete(message);
}
