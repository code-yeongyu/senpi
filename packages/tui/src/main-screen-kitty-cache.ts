import {
	deleteKittyImage,
	deleteKittyImagePlacement,
	getCapabilities,
	getKittyImagePlacement,
	isImageLine,
	type KittyImagePlacement,
} from "./terminal-image.ts";

const KITTY_ERROR_RESPONSE_PATTERN = /^\x1b_Gi=(\d+)(?:,[^;]*)?;(?!OK\x1b\\)[^\x1b]+\x1b\\$/;

function isVirtualPlacement(placement: KittyImagePlacement): boolean {
	return /(?:^|,)U=1(?:,|$)/.test(placement.sequence);
}

function withErrorReporting(placementLine: string): string {
	return placementLine.replace("\x1b_Ga=p,q=2,", "\x1b_Ga=p,q=1,");
}

export interface MainScreenKittyReplayPlan {
	readonly deletionSequence: string;
	readonly lines: readonly string[];
}

export interface KittyErrorConsumeResult {
	readonly consumed: boolean;
	readonly needsRecovery: boolean;
}

export class MainScreenKittyCache {
	private readonly uploaded = new Map<number, number>();
	private readonly placedForReplay = new Map<number, number>();
	private readonly recoveredGenerations = new Map<number, number>();

	noteLines(lines: readonly string[]): void {
		for (const line of lines) {
			if (!isImageLine(line)) continue;
			const placement = getKittyImagePlacement(line);
			if (!placement || isVirtualPlacement(placement)) continue;
			this.uploaded.set(placement.imageId, placement.transmissionGeneration);
		}
	}

	forgetIds(ids: Iterable<number>): void {
		for (const id of ids) {
			this.uploaded.delete(id);
			this.placedForReplay.delete(id);
		}
	}

	clear(): void {
		this.uploaded.clear();
		this.placedForReplay.clear();
		this.recoveredGenerations.clear();
	}

	consumeErrorResponse(data: string): KittyErrorConsumeResult {
		const match = KITTY_ERROR_RESPONSE_PATTERN.exec(data);
		if (!match) return { consumed: false, needsRecovery: false };
		const imageId = Number.parseInt(match[1] ?? "", 10);
		const placedGeneration = this.placedForReplay.get(imageId);
		if (placedGeneration === undefined) return { consumed: false, needsRecovery: false };
		this.uploaded.delete(imageId);
		this.placedForReplay.delete(imageId);
		if (this.recoveredGenerations.get(imageId) === placedGeneration) {
			return { consumed: true, needsRecovery: false };
		}
		this.recoveredGenerations.set(imageId, placedGeneration);
		return { consumed: true, needsRecovery: true };
	}

	prepareScrollbackReplay(
		newLines: readonly string[],
		previousIds: ReadonlySet<number>,
		allowPlacementReuse = !getCapabilities().tmuxPassthrough,
	): MainScreenKittyReplayPlan {
		this.placedForReplay.clear();
		const nextPlacementsByLine = new Map<number, KittyImagePlacement>();
		const retainedGenerations = new Map<number, number>();

		for (let row = 0; row < newLines.length; row++) {
			const line = newLines[row];
			if (!line || !isImageLine(line)) continue;
			const placement = getKittyImagePlacement(line);
			if (!placement || isVirtualPlacement(placement)) continue;
			nextPlacementsByLine.set(row, placement);
			retainedGenerations.set(placement.imageId, placement.transmissionGeneration);
		}

		let deletionSequence = "";
		for (const id of previousIds) {
			const nextGen = retainedGenerations.get(id);
			if (allowPlacementReuse && nextGen !== undefined && this.uploaded.get(id) === nextGen) {
				deletionSequence += deleteKittyImagePlacement(id);
			} else {
				deletionSequence += deleteKittyImage(id);
				this.uploaded.delete(id);
			}
		}

		const lines = newLines.map((line, row) => {
			const placement = nextPlacementsByLine.get(row);
			if (!placement) return line;
			if (allowPlacementReuse && this.uploaded.get(placement.imageId) === placement.transmissionGeneration) {
				this.placedForReplay.set(placement.imageId, placement.transmissionGeneration);
				return withErrorReporting(placement.replacementLine);
			}
			this.uploaded.set(placement.imageId, placement.transmissionGeneration);
			return line;
		});

		return { deletionSequence, lines };
	}
}
