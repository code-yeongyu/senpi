import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";

/** How long a learned limit holds. A route can be raised, and only a request above the old limit shows it. */
export const ROUTE_INPUT_LIMIT_TTL_MS = 24 * 60 * 60 * 1000;

interface RouteInputLimit {
	readonly limit: number;
	readonly learnedAt: number;
}

const routeOf = (model: Model<Api>): string => JSON.stringify([model.provider, model.baseUrl, model.id]);

/** On a lowered copy: the window the model has without its route's limit. */
const configuredWindow = Symbol("context window before the route's input limit");

type SizedModel = Model<Api> & { readonly [configuredWindow]?: number };

/**
 * Input limits that routes stated when they refused a request: a router in front of a model may take less than the
 * model does (senpi#10143). The limit becomes the model's window, so the footer, the compaction threshold and the size
 * checks before a switch or a fallback all read the same number.
 *
 * Models are never written to: catalog entries are shared by every runtime of the process.
 */
export class RouteInputLimits {
	private readonly path: string | undefined;
	private limits: ReadonlyMap<string, RouteInputLimit> = new Map();
	/** The last read or change of the file: those of this process follow each other. */
	private writing: Promise<void> = Promise.resolve();

	/** Without a `path` the limits last as long as this process. */
	constructor(path: string | undefined) {
		this.path = path;
	}

	/** Reads what earlier processes learned. */
	async load(): Promise<void> {
		const path = this.path;
		if (path === undefined) return;
		this.writing = this.writing.then(async () => {
			this.limits = await this.read(path);
		});
		await this.writing;
	}

	/** Remembers `limit` for the route of `model` when it is below the window in use. Returns whether it was. */
	async learn(model: Model<Api>, limit: number): Promise<boolean> {
		if (limit >= model.contextWindow) return false;
		await this.change(routeOf(model), { limit, learnedAt: Date.now() });
		return true;
	}

	/** Drops what the route of `model` stated, for a person who picks the model again. */
	async forget(model: Model<Api>): Promise<void> {
		if (this.limits.has(routeOf(model))) await this.change(routeOf(model), undefined);
	}

	/** `model`, or a copy of it with the window its route takes, or with its own again once the limit is gone. */
	sized(model: Model<Api>): Model<Api> {
		const configured = (model as SizedModel)[configuredWindow] ?? model.contextWindow;
		const learned = this.limits.size === 0 ? undefined : this.limits.get(routeOf(model));
		const contextWindow = learned && holds(learned) ? Math.min(learned.limit, configured) : configured;
		if (contextWindow === model.contextWindow) return model;
		const copy: SizedModel = { ...model, contextWindow, [configuredWindow]: configured };
		return copy;
	}

	/** `sized` for models as they are configured. */
	sizedAll(models: readonly Model<Api>[]): readonly Model<Api>[] {
		return this.limits.size === 0 ? models : models.map((model) => this.sized(model));
	}

	/** Sets or drops one route, here at once and then in the file, whose other routes are left as other processes wrote them. */
	private async change(route: string, entry: RouteInputLimit | undefined): Promise<void> {
		this.limits = withRoute(this.limits, route, entry);
		const path = this.path;
		if (path === undefined) return;
		this.writing = this.writing.then(async () => {
			const limits = withRoute(await this.read(path), route, entry);
			try {
				await mkdir(dirname(path), { recursive: true });
				const temporaryPath = `${path}.${process.pid}.tmp`;
				await writeFile(temporaryPath, `${JSON.stringify(Object.fromEntries(limits), null, 2)}\n`, { mode: 0o600 });
				await rename(temporaryPath, path);
				this.limits = limits;
			} catch {
				// The file only spares the next process one refusal; a read-only agent directory must not fail the turn.
			}
		});
		await this.writing;
	}

	private async read(path: string): Promise<Map<string, RouteInputLimit>> {
		const limits = new Map<string, RouteInputLimit>();
		let stored: unknown;
		try {
			stored = JSON.parse(await readFile(path, "utf8"));
		} catch {
			// No file yet, or a damaged one: the route states its limit again.
			return limits;
		}
		if (typeof stored !== "object" || stored === null) return limits;
		for (const [route, entry] of Object.entries(stored as Record<string, Partial<RouteInputLimit> | null>)) {
			const { limit, learnedAt } = entry ?? {};
			if (typeof limit !== "number" || typeof learnedAt !== "number") continue;
			if (Number.isSafeInteger(limit) && limit > 0 && holds({ limit, learnedAt }))
				limits.set(route, { limit, learnedAt });
		}
		return limits;
	}
}

const holds = (entry: RouteInputLimit): boolean => Date.now() - entry.learnedAt < ROUTE_INPUT_LIMIT_TTL_MS;

function withRoute(
	limits: ReadonlyMap<string, RouteInputLimit>,
	route: string,
	entry: RouteInputLimit | undefined,
): Map<string, RouteInputLimit> {
	const changed = new Map(limits);
	if (entry) changed.set(route, entry);
	else changed.delete(route);
	return changed;
}
