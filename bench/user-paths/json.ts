/** The named property of a value of unknown shape, or undefined when it has none. */
export function property(value: unknown, name: string): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, name) : undefined;
}
