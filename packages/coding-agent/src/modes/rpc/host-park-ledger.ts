import type { OpenRpcSession } from "./session-registry.ts";

/** Speculation is bounded independently of the unlimited in-process session registry. */
const MAX_PARKS = 4;
const PARK_TTL_MS = 60_000;
/** Let the claim reply and a first command reach the loop before the replacement build starts. */
const PARK_REPLACEMENT_DELAY_MS = 15;

interface Park {
	readonly ready: Promise<void>;
	readonly owner?: string;
	opened?: OpenRpcSession;
	expiry?: ReturnType<typeof setTimeout>;
	claim?: PromiseWithResolvers<void>;
	closing?: Promise<void>;
	released?: boolean;
}

interface ScheduledReplacement {
	readonly timer: ReturnType<typeof setTimeout>;
	readonly owner: string | undefined;
}

/** Owns both in-flight builds and ready parks, including the races with claim, expiry and shutdown. */
export class HostParkLedger {
	private readonly parks = new Map<string, Park>();
	private readonly replacements = new Map<string, ScheduledReplacement>();
	private stopped = false;
	private readonly close: (opened: OpenRpcSession) => Promise<void>;
	private readonly fence: ((opened: OpenRpcSession) => void) | undefined;
	constructor(close: (opened: OpenRpcSession) => Promise<void>, fence?: (opened: OpenRpcSession) => void) {
		this.close = close;
		this.fence = fence;
	}

	get size(): number {
		return this.parks.size;
	}

	async park(
		key: string,
		build: (released: () => boolean) => Promise<OpenRpcSession>,
		owner?: string,
	): Promise<"parked" | "already_parked" | "full"> {
		const existing = this.parks.get(key);
		if (existing && !existing.claim && !existing.closing && !existing.released) {
			await existing.ready;
			return "already_parked";
		}
		// A park being claimed or closed is on its way out; the replacement scheduled after it builds the next.
		if (existing) return "full";
		const replacement = this.replacements.get(key);
		if (replacement !== undefined) {
			clearTimeout(replacement.timer);
			this.replacements.delete(key);
		}
		if (this.stopped) throw new Error("host_draining");
		if (this.parks.size + this.replacements.size >= MAX_PARKS) return "full";
		const ready = Promise.withResolvers<void>();
		ready.promise.catch(() => {});
		const park: Park = { ready: ready.promise, ...(owner === undefined ? {} : { owner }) };
		// Reserved before build's first await: a second request joins, never starts another runtime.
		this.parks.set(key, park);
		try {
			park.opened = await build(() => park.released === true);
			if (!this.stopped && !park.released) {
				park.expiry = setTimeout(() => void this.retire(key, park), PARK_TTL_MS);
				park.expiry.unref?.();
			}
			ready.resolve();
			if (this.stopped || park.released) await this.retire(key, park);
			return "parked";
		} catch (cause) {
			this.parks.delete(key);
			ready.reject(cause);
			throw cause;
		}
	}

	/** A claim never waits for a build, and consumes the ready park synchronously. */
	take(key: string): OpenRpcSession | undefined {
		const park = this.parks.get(key);
		if (this.stopped || !park?.opened || park.claim || park.closing || park.released) return undefined;
		clearTimeout(park.expiry);
		park.claim = Promise.withResolvers<void>();
		return park.opened;
	}

	finish(key: string): void {
		const park = this.parks.get(key);
		this.parks.delete(key);
		park?.claim?.resolve();
	}

	replace(
		key: string,
		build: (released: () => boolean) => Promise<OpenRpcSession>,
		owner?: string,
		connected?: () => boolean,
	): void {
		if (this.stopped || this.replacements.has(key)) return;
		const timer = setTimeout(() => {
			this.replacements.delete(key);
			if (connected !== undefined && !connected()) return;
			void this.park(key, build, owner).catch((cause: unknown) => {
				process.stderr.write(`senpi rpc replacement park failed: ${String(cause)}\n`);
			});
		}, PARK_REPLACEMENT_DELAY_MS);
		timer.unref?.();
		this.replacements.set(key, { timer, owner });
	}

	/** Fences one connection's parks and replacements synchronously; accepted builds and closes keep going in the ledger. */
	releaseOwner(owner: string): void {
		for (const [key, replacement] of this.replacements) {
			if (replacement.owner !== owner) continue;
			clearTimeout(replacement.timer);
			this.replacements.delete(key);
		}
		for (const [key, park] of this.parks) {
			if (park.owner !== owner) continue;
			park.released = true;
			clearTimeout(park.expiry);
			if (park.opened !== undefined) this.fence?.(park.opened);
			if (park.claim !== undefined || park.opened === undefined) continue;
			void this.retire(key, park);
		}
	}

	/** Fences new builds synchronously; every build already accepted is closed when it finishes. */
	async stop(): Promise<void> {
		this.stopped = true;
		for (const replacement of this.replacements.values()) clearTimeout(replacement.timer);
		this.replacements.clear();
		await Promise.all(
			[...this.parks].map(async ([key, park]) => {
				await park.ready.catch(() => {});
				if (park.claim) await park.claim.promise;
				else await this.retire(key, park);
			}),
		);
	}

	private retire(key: string, park: Park): Promise<void> {
		clearTimeout(park.expiry);
		park.closing ??= (async () => {
			try {
				if (park.opened) await this.close(park.opened);
			} finally {
				if (this.parks.get(key) === park) this.parks.delete(key);
			}
		})();
		return park.closing;
	}
}
