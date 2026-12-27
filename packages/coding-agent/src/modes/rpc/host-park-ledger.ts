import type { OpenRpcSession } from "./session-registry.ts";

/** Speculation is bounded independently of the unlimited in-process session registry. */
const MAX_PARKS = 4;
const PARK_TTL_MS = 60_000;

interface Park {
	readonly ready: Promise<void>;
	readonly owner?: string;
	opened?: OpenRpcSession;
	expiry?: ReturnType<typeof setTimeout>;
	claim?: PromiseWithResolvers<void>;
	closing?: Promise<void>;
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
	constructor(close: (opened: OpenRpcSession) => Promise<void>) {
		this.close = close;
	}

	get size(): number {
		return this.parks.size;
	}

	async park(
		key: string,
		build: () => Promise<OpenRpcSession>,
		owner?: string,
	): Promise<"parked" | "already_parked" | "full"> {
		const existing = this.parks.get(key);
		if (existing && !existing.claim && !existing.closing) {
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
			park.opened = await build();
			if (!this.stopped) {
				park.expiry = setTimeout(() => void this.retire(key, park), PARK_TTL_MS);
				park.expiry.unref?.();
			}
			ready.resolve();
			if (this.stopped) await this.retire(key, park);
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
		if (this.stopped || !park?.opened || park.claim || park.closing) return undefined;
		clearTimeout(park.expiry);
		park.claim = Promise.withResolvers<void>();
		return park.opened;
	}

	finish(key: string): void {
		const park = this.parks.get(key);
		this.parks.delete(key);
		park?.claim?.resolve();
	}

	replace(key: string, build: () => Promise<OpenRpcSession>, owner?: string, connected?: () => boolean): void {
		if (this.stopped || this.replacements.has(key)) return;
		const timer = setTimeout(() => {
			this.replacements.delete(key);
			if (connected !== undefined && !connected()) return;
			void this.park(key, build, owner).catch((cause: unknown) => {
				process.stderr.write(`senpi rpc replacement park failed: ${String(cause)}\n`);
			});
		}, 0);
		timer.unref?.();
		this.replacements.set(key, { timer, owner });
	}

	/** Retires the unclaimed parks and scheduled replacements of one connection. */
	async releaseOwner(owner: string): Promise<void> {
		for (const [key, replacement] of this.replacements) {
			if (replacement.owner !== owner) continue;
			clearTimeout(replacement.timer);
			this.replacements.delete(key);
		}
		await Promise.all(
			[...this.parks].map(async ([key, park]) => {
				if (park.owner !== owner) return;
				const currentClaim = (): PromiseWithResolvers<void> | undefined => park.claim;
				const claim = currentClaim();
				if (claim !== undefined) {
					await claim.promise;
					return;
				}
				await park.ready.catch(() => {});
				const claimed = currentClaim();
				if (claimed !== undefined) {
					await claimed.promise;
					return;
				}
				await this.retire(key, park);
			}),
		);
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
