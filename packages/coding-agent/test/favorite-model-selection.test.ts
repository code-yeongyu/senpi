import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { FavoriteModelsSelectorComponent } from "../src/modes/interactive/components/favorite-models-selector.ts";
import { ModelSelectorComponent } from "../src/modes/interactive/components/model-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";
import { createHarness } from "./suite/harness.ts";

function createFakeTui(): { requestRender: () => void } {
	return {
		requestRender: () => {},
	};
}

async function waitForAsyncRender(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("favorite model selection", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("selects the highlighted favorite model with enter and toggles favorite state with Ctrl+F", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
		});
		const [modelOne, modelTwo] = harness.models;
		const favoriteIds = harness.models.map((model) => `${model.provider}/${model.id}`);
		const selectedModels: string[] = [];
		const changes: Array<string[] | null> = [];

		try {
			const selector = new FavoriteModelsSelectorComponent(
				{
					allModels: [...harness.models],
					favoriteModelIds: favoriteIds,
				},
				{
					onChange: (nextFavoriteIds) => {
						changes.push(nextFavoriteIds);
					},
					onPersist: () => {},
					onCancel: () => {},
					onSelect: (model) => {
						selectedModels.push(`${model.provider}/${model.id}`);
					},
				},
			);

			selector.handleInput("\r");
			selector.handleInput("\x06");

			expect(selectedModels).toEqual([`${modelOne.provider}/${modelOne.id}`]);
			expect(changes).toEqual([[`${modelTwo.provider}/${modelTwo.id}`]]);
			expect(stripAnsi(selector.render(120).join("\n"))).toContain("→ - faux-1");
		} finally {
			harness.cleanup();
		}
	});

	it("exposes bounded plain favorite rows and keeps favorite search active", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
		});
		try {
			const selector = new FavoriteModelsSelectorComponent(
				{ allModels: [...harness.models], favoriteModelIds: harness.models.map((model) => `${model.provider}/${model.id}`) },
				{ onChange: () => {}, onPersist: () => {}, onCancel: () => {}, onSelect: () => {} },
			);
			const view = selector.getPaletteView(120, 1);
			expect(view.title).toBe("Favorite Models");
			expect(view.rows).toHaveLength(1);
			expect(view.rows[0]).not.toContain("→");
			expect(view.selectedRow).toBe(0);
			expect(view.footer).toHaveLength(2);
			selector.handleInput("f");
			selector.handleInput("a");
			selector.handleInput("u");
			selector.handleInput("x");
			selector.handleInput("-");
			selector.handleInput("2");
			expect(selector.getPaletteView(120, 2)).toMatchObject({ query: "faux-2", selectedRow: 0 });
		} finally {
			harness.cleanup();
		}
	});

	it("toggles the highlighted /model row as a favorite with Ctrl+F", async () => {
		const harness = await createHarness({
			models: [
				{ id: "faux-1", name: "One", reasoning: true },
				{ id: "faux-2", name: "Two", reasoning: true },
			],
		});
		const [modelOne] = harness.models;
		const changes: Array<string[] | null> = [];

		try {
			const selector = new ModelSelectorComponent(
				createFakeTui(),
				modelOne,
				harness.settingsManager,
				harness.session.modelRegistry,
				[],
				() => {},
				() => {},
				undefined,
				{
					favoriteModelIds: [],
					onFavoriteChange: (favoriteModelIds) => {
						changes.push(favoriteModelIds);
					},
				},
			);

			await waitForAsyncRender();
			selector.handleInput("\x06");

			expect(changes).toEqual([[`${modelOne.provider}/${modelOne.id}`]]);
			expect(stripAnsi(selector.render(120).join("\n"))).toContain("* faux-1");
		} finally {
			harness.cleanup();
		}
	});
});
