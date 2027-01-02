declare module "signal-exit" {
	function onExit(
		callback: (code: number | null, signal: NodeJS.Signals | null) => void,
		options?: { readonly alwaysLast?: boolean },
	): () => void;
	export default onExit;
}

declare module "signal-exit/signals.js" {
	const signals: NodeJS.Signals[];
	export default signals;
}
