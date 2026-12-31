import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
	private limits: Map<string, RouteInputLimit> | undefined;

	/** Without a `path` the limits last as long as this process. */
	constructor(path: string | undefined) {
		this.path = path;
	}

	/** Remembers `limit` for the route of `model` when it is below the window in use. Returns whether it was. */
	learn(model: Model<Api>, limit: number): boolean {
		if (limit >= model.contextWindow) return false;
		// Another process may have learned a limit since this one read the file.
		this.limits = this.read();
		this.limits.set(routeOf(model), { limit, learnedAt: Date.now() });
		this.save();
		return true;
	}

	/** Drops what the route of `model` stated, for a person who picks the model again. */
	forget(model: Model<Api>): void {
		this.limits = this.read();
		if (this.limits.delete(routeOf(model))) this.save();
	}

	/** `model`, or a copy of it with the window its route takes, or with its own again once the limit is gone. */
	sized(model: Model<Api>): Model<Api> {
		this.limits ??= this.read();
		const configured = (model as SizedModel)[configuredWindow] ?? model.contextWindow;
		const learned = this.limits.size === 0 ? undefined : this.limits.get(routeOf(model));
		const holds = learned !== undefined && Date.now() - learned.learnedAt < ROUTE_INPUT_LIMIT_TTL_MS;
		const contextWindow = holds ? Math.min(learned.limit, configured) : configured;
		if (contextWindow === model.contextWindow) return model;
		const copy: SizedModel = { ...model, contextWindow, [configuredWindow]: configured };
		return copy;
	}

	private read(): Map<string, RouteInputLimit> {
		const limits = new Map(this.limits);
		if (this.path === undefined) return limits;
		let stored: unknown;
		try {
			stored = JSON.parse(readFileSync(this.path, "utf8"));
		} catch {
			// No file yet, or a damaged one: the route states its limit again.
			return limits;
		}
		if (typeof stored !== "object" || stored === null) return limits;
		for (const [route, entry] of Object.entries(stored as Record<string, Partial<RouteInputLimit> | null>)) {
			const { limit, learnedAt } = entry ?? {};
			if (typeof limit !== "number" || typeof learnedAt !== "number") continue;
			if (!Number.isSafeInteger(limit) || limit <= 0) continue;
			if ((limits.get(route)?.learnedAt ?? 0) < learnedAt) limits.set(route, { limit, learnedAt });
		}
		return limits;
	}

	private save(): void {
		if (this.path === undefined || this.limits === undefined) return;
		const now = Date.now();
		const kept = [...this.limits].filter(([, entry]) => now - entry.learnedAt < ROUTE_INPUT_LIMIT_TTL_MS);
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			const temporaryPath = `${this.path}.${process.pid}.tmp`;
			writeFileSync(temporaryPath, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`, { mode: 0o600 });
			renameSync(temporaryPath, this.path);
		} catch {
			// The file only spares the next process one refusal; a read-only agent directory must not fail the turn.
		}
	}
}
