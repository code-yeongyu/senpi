import { createHash } from "node:crypto";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import bashTimeoutExtension from "../../src/core/extensions/builtin/bash-timeout/index.ts";
import imageGenExtension from "../../src/core/extensions/builtin/imagegen/index.ts";
import { presetSharedSections } from "../../src/core/extensions/builtin/prompt-preset/contract.ts";
import promptPresetExtension from "../../src/core/extensions/builtin/prompt-preset/index.ts";
import {
	AUTO_RESOLVED_PRESET_NAMES,
	buildDynamicSystemPrompt,
	resolvePreset,
} from "../../src/core/extensions/builtin/prompt-preset/public.ts";
import type { PromptPresetName } from "../../src/core/extensions/builtin/prompt-preset/settings.ts";
import terminalExtension from "../../src/core/extensions/builtin/terminal/index.ts";
import todowriteExtension from "../../src/core/extensions/builtin/todotools/index.ts";
import webfetchExtension from "../../src/core/extensions/builtin/webfetch/index.ts";
import websearchExtension from "../../src/core/extensions/builtin/websearch/index.ts";
import type { ExtensionFactory } from "../../src/core/extensions/types.ts";
import { createHarness, type Harness } from "./harness.ts";
import { BASELINE_OPTIONS, BASELINE_SURFACES, WORKSTATION_FACTS } from "./prompt-presets-baseline-fixtures.ts";

// senpi#5665: the Opus and Fable presets render the shared sections as they were before the senpi#5335
// diet (main 037918157); every other preset and the default prompt render them as on main 836fe1c75.
// Each expected value is the sha256 of the prompt rendered at that source commit, re-pinned where a later
// change moved the tool surface: senpi#6272 made generate_image eval-only, so the eval variants name
// tool.generate_image in the eval-only paragraph and the no-eval variants list it as a direct tool; senpi#6358
// replaced the smallest-change rule with the ownership rule in every core and in the shared Style, Intent Gate
// and claim-audit sentences, so every hash is re-pinned to that rendering (the full/diet split is unchanged).
// senpi#6681 named the `<device>/<session>` monitor target in the terminal prompt's rpc line;
// every REQUEST_ROWS hash (both sources) is re-pinned; PRESET_ROWS are unchanged.
// senpi#9355 updated Task_Management and the todo tool snippet/guidelines; REQUEST_ROWS re-pinned; PRESET_ROWS unchanged.
// senpi#10311 replaced the permission-begging/external-write/option-choice gates with the delegated-execution and human-gate contract across all presets; PRESET_ROWS and REQUEST_ROWS re-pinned.

vi.mock("../../src/core/dynamic-prompt/workstation.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/core/dynamic-prompt/workstation.ts")>();
	return {
		...actual,
		buildWorkstationSection: (options: Parameters<typeof actual.buildWorkstationSection>[0]) =>
			actual.buildWorkstationSection({ ...options, facts: WORKSTATION_FACTS }),
	};
});

const serverSearch = vi.hoisted(() => ({ on: false }));
vi.mock("../../src/core/extensions/builtin/websearch/server-search.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../src/core/extensions/builtin/websearch/server-search.ts")>();
	return {
		...actual,
		hasServerSearch: (model: Parameters<typeof actual.hasServerSearch>[0]) =>
			serverSearch.on || actual.hasServerSearch(model),
	};
});

type SourceCommit = "037918157" | "836fe1c75";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const FULL_PRESETS: readonly PromptPresetName[] = [
	"claude-fable-5",
	"claude-fable-5-1",
	"claude-fable-5-2",
	"claude-opus-5-6",
	"claude-opus-5-5",
	"claude-opus-5",
	"claude-opus-4-8",
	"claude-opus-4-7",
	"claude-opus-4-6",
	"claude-opus-4-5",
	"gemini-4-neon",
];

const PRESET_ROWS: ReadonlyArray<{
	readonly preset: PromptPresetName;
	readonly source: SourceCommit;
	readonly hashes: Readonly<Record<string, string>>;
}> = [
	{
		preset: "claude-fable-5",
		source: "037918157",
		hashes: {
			"terminal:0": "4ce8ac2b4c67c44d1835c7f2fe2832d9910f1d964e7203b5abc83b8a75dc515a",
			"terminal:1": "4effe9fd6fc76205c22acdae18fa880ec54ae0c9644bf74be16612dfca3cc1de",
			"app:0": "15d532fe9d32865decfe323642d6806486248f3745c434e0851f8edcdf8e53ab",
			"app:1": "de7018632d01882dcf963dfdde2c15f5a9ada83cdd8fff59b87fa97d134a3aa3",
			"chat:0": "05851b5308b255d22f2aa73f39b0f29f7f69051783fa17d052be978417326536",
			"chat:1": "d47177c1ffd8b60e51de0b4eb00760fa48f29c4b03a31621e3851cdaffd222f8",
		},
	},
	{
		preset: "claude-fable-5-1",
		source: "037918157",
		hashes: {
			"terminal:0": "e4ef4f4de77de89d71f0cb9241b7f9eae6c147a20c307b2cbce4923bd0f2e68d",
			"terminal:1": "40ace55eb2a1ce3ae00d8967d2b65e7e243dc864219d50692eeaa929b9db1d04",
			"app:0": "177765b21185480d26d9a0a138ab9b35b46518d583402d06945198ce4e2cf6d4",
			"app:1": "9c2dc5797ba84f41160972f9c58b4fe7137aa6713d396b938e24802112dad263",
			"chat:0": "86c5d4f599c8d8b245c84efb01f903e282387a1029529d90c437f22c6404de37",
			"chat:1": "651e7e7a50bb6d174f90989928ceb09914fe2de9a1d84ca6b32bdd37086dbe66",
		},
	},
	{
		preset: "claude-fable-5-2",
		source: "037918157",
		hashes: {
			"terminal:0": "b27f8307d066ee1aecc76ce09be9ad1eea167ceed08abb4d423361b3d267c7f7",
			"terminal:1": "e49b3856a3748d97bea81d5769ded069245449b4bda8975bda404e2be83d4392",
			"app:0": "23984d3918634e51e6b43263772cdaae1f72266446c341b65d992466f44bf1fd",
			"app:1": "04fe1e831a49effc05aee1c22c10733269fc53389408e7abd5aef96c4ac5f817",
			"chat:0": "3d36ff22c40318a2f05aa150670fb817538cc562d5d013bfaab94c999b5c2655",
			"chat:1": "0caa5480a83f9a1f2190c6aa2fc2ae7e33ece9df34e8772bd57b5ecee7714b4e",
		},
	},
	{
		preset: "claude-opus-5-5",
		source: "037918157",
		hashes: {
			"terminal:0": "14eede1e7449d71a76545a2e90cb50633e0592d8b0780cce27e343264f09473f",
			"terminal:1": "492cdb578337bc073eb067a400aaeca6f965944811b4ee9fbe1e764d6949a7b6",
			"app:0": "ff8f737d71a89c8f7067ef1e51ab892152732207e67ce7e2a241eec8beda0464",
			"app:1": "d6f3ba43ceced3714b73714e7de03fb57539d6284e77a7ad46635a90a6a83f2d",
			"chat:0": "4fb540bb9fa37135f5355167ea98b38118bb4ea02d5537ef51d71b15b6ced13f",
			"chat:1": "eda713fc9420ef01d9ef45a0ba9c94c37bf2ed76a08aaf75b5b4868108381f76",
		},
	},
	{
		preset: "claude-opus-5",
		source: "037918157",
		hashes: {
			"terminal:0": "2c9f056c6c2c3ad5ec6bf573ad703fed767e8f72c412d6712fb766b9889089b2",
			"terminal:1": "6e5c8aff44720f5cd4ca4e20bd95a6f98fb1343891a563d2b4898e1320dde620",
			"app:0": "aed67b9d561d01111920e15b1a0e16470d8e6bf4fbeb8ef2452b53b82d52f188",
			"app:1": "1c1901da6627d0a265502671d463586c3f8cb224050443dd5782f594f56e3665",
			"chat:0": "0c5fb9ecc3d2b4e4ab600715b321ffc1ee845ae8389c7b1eeafb34ee99c5ed6f",
			"chat:1": "de38b0a947ba99da6c025ce37b3d46c5a2a1b6c12c0be2c23e130be486346f40",
		},
	},
	{
		preset: "claude-opus-4-8",
		source: "037918157",
		hashes: {
			"terminal:0": "8e0b3528854488e2a74af40991c305806802f8439ebe01aa97798da66fd99218",
			"terminal:1": "dc4a21ae5f925dbb909d6e507ff90337d7ce84f384e24a793ffcc69da7468ce5",
			"app:0": "2f01c9f1e4d1270b7d593bb8e06e05f2ea04ebb0f4bf2039f945eafdad5b6545",
			"app:1": "be21f080b0e2cbaf253b9bf05738cafb90c54fce0eb725d7a40a595d2da63552",
			"chat:0": "7aa1feab9fa5b489951a00c0fbab07b802044a3eaa1bee82a251c9960f734d0a",
			"chat:1": "5548657db5c11dbb5b38ce300d78d89bc66bdf64b6f1b47fb7d261101a68e4de",
		},
	},
	{
		preset: "claude-opus-4-7",
		source: "037918157",
		hashes: {
			"terminal:0": "247412603e2dbb46f01110e5fc64495e7826031d6af9b9b81f38554eb1179fa2",
			"terminal:1": "3c967965aa12d662ed629eb914233b003a231c0ec342d21c768dff0f1be7d27b",
			"app:0": "ff9e24308f985497e898441b902c98e1d8eb39ad6bddb71acbfa39a3e59a2101",
			"app:1": "f532faaed3b5d26a33222a7c95af5de4440557a732eae8401d5fb251d7b9689a",
			"chat:0": "614c556a885f55a6c6a2c4024a8df26cad8178468e4d7d69f684fa5b97669665",
			"chat:1": "4e4795facb7a0649dba112f4994776c65bf26f4523d23d0c1cd77119f7793af3",
		},
	},
	{
		preset: "claude-opus-4-6",
		source: "037918157",
		hashes: {
			"terminal:0": "a612a8b6198dc4065b23d1c312afc3d24a9714d21e895565bf59516fab5c0688",
			"terminal:1": "7b768d66693b4bed926e013a023bb61cecdedf6d5c54835a9418edfc5ff6f2d1",
			"app:0": "7fda8c3c29b13b33b351934a8b03f8438172db37d9b62810bbc6b81864fe7724",
			"app:1": "ae9beef84df437e6705503ba0b698a07e970e2361425c1c64f8bcb4bc98aa81e",
			"chat:0": "be8a4894c1216d1b4e4b171bbaf91e3651df606ede2177ffd8f7a634b122c45e",
			"chat:1": "8b166395bbd01c7321c0bd7a42c5ad9b581cfef31ba92e0cbadc49d8cc3869fa",
		},
	},
	{
		preset: "claude-opus-4-5",
		source: "037918157",
		hashes: {
			"terminal:0": "de89e0f3f6e06cbface4550231abdb677bdc914433d5a30551eb3dce378767c6",
			"terminal:1": "2a00a229cf571fe8cf9c378a9ae2cebca1a21d359260fd107f35e129e2bfa12b",
			"app:0": "0a574a7c809b0065cbfb6500aef779956b6469d54d8d737b5ddd9eb43cd75549",
			"app:1": "e882fadd939975d605349477f8e433f07b7d933edef4d6e39292f8826dd97dc2",
			"chat:0": "df0504a5d46aaa3a7a2a6bc10837a3f33249ec690a9f8178bf584e1e3b9e8c3a",
			"chat:1": "b8ad3f375f88f3620ea2622d1c3fac38584b7c0753d6f42be48f8fafd95c3bbb",
		},
	},
	{
		preset: "glm-5.3",
		source: "836fe1c75",
		hashes: {
			"terminal:0": "1cbf0615f56c008d1f4103b684ee9ba51a827addefe1530b1f11ee56fd0df420",
			"terminal:1": "325117d94ae00d943fd0dc5b62de8dcdbce08682adf3e1937e3fb8f8163b9b3f",
			"app:0": "044a5837e5ae9bb3df12f3c84433893e0c4c29e1fc49912715946fc0495787bb",
			"app:1": "06b5eb6013fc0db24f9993a55d2dd99b72a85b5afe21619c8a3c1dcfe1166b3f",
			"chat:0": "d1887a6a69dec2d37c12c60acca8d73b73afb344f6f7ef5a707f811b550272e4",
			"chat:1": "ed6b1b4ceab899fff3be6d32914449f31e4721c47da09b6c68efc81bfc18f944",
		},
	},
	{
		preset: "gpt-6-astra",
		source: "836fe1c75",
		hashes: {
			"terminal:0": "6f00e6d0ad031151988c36007fac8c810a7e47efbe1631e378d729f283eb703d",
			"terminal:1": "ce5ea88eef06d12e5735e0083194d5c89852624a5ff268cc08a02f6366887428",
			"app:0": "aa95737504b1fea3328b27ac4918ae848e53d64ef7b612c9e98edb6ca40d58c3",
			"app:1": "860def0ab9f7ead2a28ba0bf38e4b9f573232527991146cab266544b5266feab",
			"chat:0": "a7ff55a8948dcd4d03d88a56f465413812618f75b0fba73c6587c5393994d94b",
			"chat:1": "1a597498264423f1168820587286b5817a53417ca97caa8e76fe0e2466484282",
		},
	},
	{
		preset: "auto",
		source: "836fe1c75",
		hashes: {
			"terminal:0": "76c35c7bd879e3cc54aceb4f810cedcb9bb52c4f521c92767b264a921bf13a3a",
			"terminal:1": "aef9b69f4a059c75931af1d8e8cca4d38b31425af7a7b5b132da9ce425093e17",
			"app:0": "dbbf0090ce8b094120388b2adf599d2b8f3c475124fe2afcc79d146d4a4b3bc5",
			"app:1": "93a6b184070133294f7becba2a5245a6628b7f86bc93287f11c3f8aae0224ab2",
			"chat:0": "2c05734c5bf5015b134a2297b7556bdadde1d925f7c438e8ec469e5f48d8dca7",
			"chat:1": "b2acad0c487dccb9a69237347283244901789a24698fd5da5e9f919f4d3e7cdc",
		},
	},
];

const VARIANTS = {
	"eval-false": { eval: false },
	"eval-true": { eval: true },
	"app-eval-true": { eval: true, app: true },
	"app-eval-false": { eval: false, app: true },
	"search-eval-true": { eval: true, serverSearch: true },
	"nativebash-eval-false": { eval: false, nativeBash: true },
	"nativebash-eval-true": { eval: true, nativeBash: true },
} as const satisfies Record<string, { eval: boolean; app?: true; serverSearch?: true; nativeBash?: true }>;

type VariantName = keyof typeof VARIANTS;

const REQUEST_ROWS: ReadonlyArray<{
	readonly modelId: string;
	readonly source: SourceCommit;
	readonly hashes: Readonly<Partial<Record<VariantName, string>>>;
}> = [
	{
		modelId: "claude-opus-5.5",
		source: "037918157",
		hashes: {
			"eval-false": "251a78dbda4097edb63ec5b7752a8e55e5e0c118c93f6324df3cbd266502cd70",
			"eval-true": "c4732d69b3ff783f83c302d82fede3ea5bba912907c17cf1d304eddb434ebd06",
			"app-eval-true": "c45c88514c2945bfe9b04f79bcc759a0e10a9e4ba8a4f4f288b7add777de4d3d",
			"search-eval-true": "fed40de1f1a6736a62e13dab563a4310e201f06139614ea08f171d80f632e338",
		},
	},
	{
		modelId: "claude-fable-5.1",
		source: "037918157",
		hashes: {
			"eval-false": "f9b3196ad889a582a2fd4f28682c39d5fcf2f97e74ed10c77a23c983dd541e1d",
			"eval-true": "976d4930297c7f2037a1aa6f1da811f47c264bbf7023ae715f3d7700e47cbbe8",
			"app-eval-true": "88771850465070e4c0a94ba0fe630f24ffd7395ff958313059b47848c78557d5",
			"search-eval-true": "aa066bdeb8804cd24b93fb2ff5fe7bee7bc61500130bab782676e4477d33067d",
		},
	},
	{
		modelId: "claude-opus-4-7",
		source: "037918157",
		hashes: {
			"eval-false": "b95222d40dab934ff4a835be5f1a3b07af2a18964ecfb410e029d35b3ef7d5b2",
			"eval-true": "98b542eead321816840e2a5eb408045325da41647556cd1fe17afffca512a433",
			"app-eval-true": "4da11d9647b4852d24db294d0e8af0bda0460fddef3e32cd45e84f81568ed443",
			"search-eval-true": "ba4a713ee62e9bccd6010b938d69a00a51ebce74ee4780c46cf7a4d45f4a4e52",
		},
	},
	{
		modelId: "glm-5.3",
		source: "836fe1c75",
		hashes: {
			"eval-false": "1d1f0ef56b4ac79cf5911aa43ec94c311d52f8bfaab5d3ee5c1a1c0546b47376",
			"eval-true": "3528ac7f356931d3cd50dd5910afb5b9c1919b0aec35c409da51fa5b681f54e1",
			"app-eval-true": "a8cea812692f664bbb82b5a534d85818775b50c4bdf777ec398508c45add2727",
			"search-eval-true": "6b00afbb3c5072ce0fd122ac8c0fa99a057ee6f19d518b4b5c24977d4ca30695",
		},
	},
	{
		// This is the GPT-6 family baseline, still shipped for Sol after Astra moved to the 6.2 core.
		modelId: "gpt-6-sol",
		source: "836fe1c75",
		hashes: {
			"eval-false": "c0073a07a19499032e6d8ec3c82785273d546ef6bfd48111d3dff3e1c67a531d",
			"eval-true": "a97d014d95baf6ae8c22d2083f5ef7dee4792887a8a994e4e093931d615d4c41",
			"app-eval-true": "c6bbfd05a657661cceb2b461c196402c79455e315331a5d1b3e66581d781dd47",
			"app-eval-false": "b695e4d9ec9b66666d154fda5187c3c9bc1ce35c31efd0c04d7d74ab1829dd1d",
			"search-eval-true": "156d7321f38e11f94b4925b3b699d3059cae198e405fcabe7b5d4b7bbc3db6d2",
			"nativebash-eval-false": "c0073a07a19499032e6d8ec3c82785273d546ef6bfd48111d3dff3e1c67a531d",
			"nativebash-eval-true": "a97d014d95baf6ae8c22d2083f5ef7dee4792887a8a994e4e093931d615d4c41",
		},
	},
	{
		modelId: "test-default-model",
		source: "836fe1c75",
		hashes: {
			"eval-false": "75cc570c4aee9cb3436b07da621f13b3a878792ef338eb7af19392fcc50b4dcc",
			"eval-true": "d571c0e5c7b2616172cdb143197cdf6a4b1cfcf8b386353a90569b47d2f90eec",
			"app-eval-true": "549f542ce92ef40e447f310667b98cbf4b65800e49cb96144e94577cbd5a688b",
			"search-eval-true": "c23c9ebbcec16c53240693bdce039f5bc3cf93ef2f169bb97b4309ce7c2a95db",
		},
	},
];

const harnesses: Harness[] = [];
afterEach(() => {
	for (const harness of harnesses.splice(0)) harness.cleanup();
	vi.unstubAllEnvs();
	serverSearch.on = false;
});

/** The first-turn system prompt with the default tools and the builtins that append shared prompt text. */
async function firstTurnPrompt(modelId: string, variant: (typeof VARIANTS)[VariantName]): Promise<string> {
	if ("app" in variant) vi.stubEnv("SENPI_PROMPT_SURFACE", "app");
	vi.stubEnv("PI_ANTHROPIC_BASH", "nativeBash" in variant ? "1" : "0");
	serverSearch.on = "serverSearch" in variant;
	const extensionFactories: Array<{ factory: ExtensionFactory; path: string }> = [
		{ factory: imageGenExtension, path: "<builtin:imagegen>" },
		{ factory: promptPresetExtension, path: "<builtin:prompt-preset>" },
		{ factory: todowriteExtension, path: "<builtin:todowrite>" },
		{ factory: bashTimeoutExtension, path: "<builtin:bash-timeout>" },
		{ factory: terminalExtension, path: "<builtin:terminal>" },
		{ factory: websearchExtension, path: "<builtin:websearch>" },
		{ factory: webfetchExtension, path: "<builtin:webfetch>" },
	];
	if (variant.eval) {
		extensionFactories.push({
			path: "/fixture/eval.ts",
			factory: (pi) => {
				pi.registerTool({
					name: "eval",
					label: "eval",
					description: "Evaluate code.",
					promptSnippet: "Run one incremental code cell.",
					parameters: Type.Object({}),
					execute: async () => ({ content: [], details: {} }),
				});
			},
		});
	}
	const openai = modelId.startsWith("gpt");
	const harness = await createHarness({
		extensionFactories,
		api: openai ? "openai-responses" : "anthropic-messages",
		provider: openai ? "openai" : modelId.startsWith("glm") ? "zai" : "anthropic",
		models: [{ id: modelId, reasoning: false }],
	});
	harnesses.push(harness);
	await harness.session.bindExtensions({});
	const build = harness.getExtensionRunner().createContext().getPromptCachePrefixRequest;
	if (!build) throw new Error("Missing prefix builder");
	const result = await build({ sizesOnly: true });
	if (result.status !== "ready") throw new Error(result.reason);
	return (result.request.context.systemPrompt ?? "").split(harness.tempDir).join("<TMP>");
}

describe("shared sections per preset (senpi#5665)", () => {
	it("declares full shared sections for exactly the Opus, Fable and Neon presets", () => {
		for (const name of ["gpt-5", ...AUTO_RESOLVED_PRESET_NAMES] as const) {
			expect(presetSharedSections(name), name).toBe(FULL_PRESETS.includes(name) ? "full" : "diet");
		}
		expect(presetSharedSections(undefined)).toBe("diet");
		expect(presetSharedSections("gpt-6-astra")).toBe("diet");
	});

	it.each(PRESET_ROWS)("renders $preset byte-equal to $source on every surface and option", ({ preset, hashes }) => {
		for (const surface of BASELINE_SURFACES) {
			for (const [index, input] of BASELINE_OPTIONS.entries()) {
				const options = { ...input, surface };
				const rendered = resolvePreset({ provider: "synthetic", id: "unknown" }, { promptPreset: preset }, options);
				const prompt = rendered?.prompt ?? buildDynamicSystemPrompt(options);
				expect(sha256(prompt), `${preset}:${surface}:${index}`).toBe(hashes[`${surface}:${index}`]);
			}
		}
	});

	describe.each(REQUEST_ROWS)("first-turn prompt with tools for $modelId equals $source", ({ modelId, hashes }) => {
		it.each(Object.entries(hashes))("%s", async (variantName, expected) => {
			const prompt = await firstTurnPrompt(modelId, VARIANTS[variantName as VariantName]);
			expect(sha256(prompt)).toBe(expected);
		});
	});

	it.each(Object.keys(VARIANTS) as VariantName[])(
		"shares the assembled GPT-6.2 first-turn prompt with Astra: %s",
		async (variantName) => {
			const variant = VARIANTS[variantName];
			const astra = await firstTurnPrompt("gpt-6-astra", variant);
			const astra62 = await firstTurnPrompt("gpt-6.2-astra", variant);
			expect(astra).toBe(astra62);
		},
	);
});
