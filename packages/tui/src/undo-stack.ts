/**
 * Generic undo stack with clone-on-push semantics.
 *
 * Stores detached copies of state snapshots: deep clones by default, or the
 * owner's clone for its own snapshot shape. Popped snapshots are returned
 * directly (no re-cloning) since they are already detached.
 */
export class UndoStack<S> {
	private stack: S[] = [];
	private readonly clone: (state: S) => S;

	/** `clone` must return a copy that shares no mutable state with its input. */
	constructor(clone: (state: S) => S = (state) => structuredClone(state)) {
		this.clone = clone;
	}

	/** Push a detached copy of the given state onto the stack. */
	push(state: S): void {
		this.stack.push(this.clone(state));
	}

	/** Pop and return the most recent snapshot, or undefined if empty. */
	pop(): S | undefined {
		return this.stack.pop();
	}

	/** Remove all snapshots. */
	clear(): void {
		this.stack.length = 0;
	}

	get length(): number {
		return this.stack.length;
	}
}
