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

/**
 * Input limits that routes stated when they refused a request: a router in front of a model may take less than the
 * model does (senpi#10143). The limit becomes the model's window, so the footer, the compaction threshold and the size
 * checks before a switch or a fallback all read the same number.
 */
export class RouteInputLimits {
	private readonly path: string | undefined;
	private limits: Map<string, RouteInputLimit> | undefined;
	/** The window each lowered model had, for when its limit lapses. */
	private readonly configuredWindows = new WeakMap<Model<Api>, number>();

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
		this.apply(model);
		return true;
	}

	/** Gives `model` the window its route takes, or its own again once the limit has lapsed. */
	apply(model: Model<Api>): void {
		this.limits ??= this.read();
		if (this.limits.size === 0) return;
		const configured = this.configuredWindows.get(model) ?? model.contextWindow;
		const learned = this.limits.get(routeOf(model));
		if (learned && learned.limit < configured && Date.now() - learned.learnedAt < ROUTE_INPUT_LIMIT_TTL_MS) {
			this.configuredWindows.set(model, configured);
			model.contextWindow = learned.limit;
		} else if (this.configuredWindows.delete(model)) {
			model.contextWindow = configured;
		}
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
