import {
	deleteKittyImage,
	deleteKittyImagePlacement,
	getKittyImagePlacement,
	isImageLine,
	type KittyImagePlacement,
} from "./terminal-image.ts";

function isVirtualPlacement(placement: KittyImagePlacement): boolean {
	return /(?:^|,)U=1(?:,|$)/.test(placement.sequence);
}

export interface MainScreenKittyReplayPlan {
	readonly deletionSequence: string;
	readonly lines: readonly string[];
}

export class MainScreenKittyCache {
	private readonly uploaded = new Map<number, number>();

	noteLines(lines: readonly string[]): void {
		for (const line of lines) {
			if (!isImageLine(line)) continue;
			const placement = getKittyImagePlacement(line);
			if (!placement || isVirtualPlacement(placement)) continue;
			this.uploaded.set(placement.imageId, placement.transmissionGeneration);
		}
	}

	forgetIds(ids: Iterable<number>): void {
		for (const id of ids) this.uploaded.delete(id);
	}

	clear(): void {
		this.uploaded.clear();
	}

	prepareScrollbackReplay(newLines: readonly string[], previousIds: ReadonlySet<number>): MainScreenKittyReplayPlan {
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
			if (nextGen !== undefined && this.uploaded.get(id) === nextGen) {
				deletionSequence += deleteKittyImagePlacement(id);
			} else {
				deletionSequence += deleteKittyImage(id);
				this.uploaded.delete(id);
			}
		}

		const lines = newLines.map((line, row) => {
			const placement = nextPlacementsByLine.get(row);
			if (!placement) return line;
			if (this.uploaded.get(placement.imageId) === placement.transmissionGeneration) {
				return placement.replacementLine;
			}
			this.uploaded.set(placement.imageId, placement.transmissionGeneration);
			return line;
		});

		return { deletionSequence, lines };
	}
}
