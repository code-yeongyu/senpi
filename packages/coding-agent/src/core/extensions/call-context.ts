/**
 * The context of one call: `own` holds what belongs to the call, every other member is read from `shared`.
 *
 * Extensions spread contexts, list their keys and assign to them, so the members have to look own and enumerable;
 * inheriting from `shared` would drop them from a spread. Copying all of them into each context costs more than most
 * handlers do (senpi#9705), so a member is copied when a handler asks for its descriptor or changes it, and all of
 * them when it looks at the object as a whole.
 */
export function contextForCall<Own extends object, Shared extends object>(own: Own, shared: Shared): Own & Shared {
	return new Proxy<Own & Shared>(own as Own & Shared, new CallContextHandler(shared));
}

/** Whatever these traps report really is on `own`, so the engine's proxy invariants hold for any descriptor. */
class CallContextHandler implements ProxyHandler<object> {
	/** Undefined once every member was copied: from then on a deleted member must stay deleted. */
	private shared: object | undefined;

	constructor(shared: object) {
		this.shared = shared;
	}

	get(own: object, key: PropertyKey, receiver: unknown): unknown {
		return Reflect.get(this.shared === undefined || Object.hasOwn(own, key) ? own : this.shared, key, receiver);
	}

	has(own: object, key: PropertyKey): boolean {
		return Reflect.has(own, key) || (this.shared !== undefined && Reflect.has(this.shared, key));
	}

	getOwnPropertyDescriptor(own: object, key: PropertyKey): PropertyDescriptor | undefined {
		this.copyMember(own, key);
		return Reflect.getOwnPropertyDescriptor(own, key);
	}

	defineProperty(own: object, key: PropertyKey, descriptor: PropertyDescriptor): boolean {
		this.copyMember(own, key);
		return Reflect.defineProperty(own, key, descriptor);
	}

	set(own: object, key: PropertyKey, value: unknown, receiver: unknown): boolean {
		this.copyMember(own, key);
		return Reflect.set(own, key, value, receiver);
	}

	ownKeys(own: object): Array<string | symbol> {
		this.copyAll(own);
		return Reflect.ownKeys(own);
	}

	deleteProperty(own: object, key: PropertyKey): boolean {
		this.copyAll(own);
		return Reflect.deleteProperty(own, key);
	}

	preventExtensions(own: object): boolean {
		this.copyAll(own);
		return Reflect.preventExtensions(own);
	}

	private copyMember(own: object, key: PropertyKey): void {
		if (this.shared === undefined || Object.hasOwn(own, key)) return;
		const descriptor = Reflect.getOwnPropertyDescriptor(this.shared, key);
		if (descriptor !== undefined) Object.defineProperty(own, key, descriptor);
	}

	private copyAll(own: object): void {
		if (this.shared === undefined) return;
		for (const key of Reflect.ownKeys(this.shared)) this.copyMember(own, key);
		this.shared = undefined;
	}
}
