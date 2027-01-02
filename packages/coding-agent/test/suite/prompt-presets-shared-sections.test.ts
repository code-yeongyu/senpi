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
			"terminal:0": "bc771ff22bb42710974459e3f406f713cde9575f94621b084838e6fc5c474bbf",
			"terminal:1": "451fe8db8b25ca4ae103c916d4b7ab9fe61ca1b3e7697ebab40265fa4de549ab",
			"app:0": "6d8451fc064d245d3120c74e5d607e24869d79a50e2386b0d025c989d11b6180",
			"app:1": "636d2d928bc03101856ca979082c0452b66c462cd75aaeab9e567cd82a982025",
			"chat:0": "e6e6543c26b018ec98b16296c565ce8ef5283fa00d0d82ada2d9bba7aa7b558a",
			"chat:1": "7d7add705cd6c21a143deb228a46050f0d51ba7fd24638067587d0e85596520b",
		},
	},
	{
		preset: "claude-fable-5-1",
		source: "037918157",
		hashes: {
			"terminal:0": "d13a37eee1a4cadd66ac3d6f44c938d1a7a9368f0eff49dcfcb69018ac0e2ba2",
			"terminal:1": "689a49aea10563c9d513c7f16f7cb2bfc490f9c717ccae211661780d11711884",
			"app:0": "6712d6ed174f75c04cc1a7993c4599f724bd4eb1c23ea9f45e475573ef8f4b50",
			"app:1": "e81a55a9910352745ea9c99eea3ecbb5104a12db4c2630126138646cdf0361db",
			"chat:0": "ed2e930475a602be8cfe0be2a88cc0304243a0f0aea8ca35f9d74e587907b219",
			"chat:1": "93b40cc7a7881baee86c48577ab51eb29d4375591974854c8bf352351b6f8600",
		},
	},
	{
		preset: "claude-fable-5-2",
		source: "037918157",
		hashes: {
			"terminal:0": "95fc287afed33c070b6819a03bcbfb1cba86f136c913f10f3fd02e902a722cc9",
			"terminal:1": "aa378ce1dd8a4c3702955fb810aa71de42fe2579bd04fff747c9584dca1787fe",
			"app:0": "69eb0ca020ca2df0ec38c262486faaa400fdd1be3b07305e87e445b95a8b137b",
			"app:1": "8ead02ef9dc98d922fdb33ca43ae32abbf7d40d15b610299063dcc4c3ed7da71",
			"chat:0": "c3f0537ebfb4262708d6d2c98800540099b4a46f625a053165da03529f9eb70a",
			"chat:1": "0ef61cd04f8e5bbbc18bd00b6e8ab703b1170a57a2c03b648cf6aaf332a43e37",
		},
	},
	{
		preset: "claude-opus-5-5",
		source: "037918157",
		hashes: {
			"terminal:0": "7b864ea96a76f7b3c6761a001922963d052655781e6bf6759961c9b11a4eaf2b",
			"terminal:1": "6ce3c13626f9135b39bc8f1219750a6480d564b5c56b624b3bd8f821e6493917",
			"app:0": "db49dd68e15c02bc123829c9d65095e92c740987e97f25de7643050c63d89c55",
			"app:1": "bbb19ee988c6bab5eb90426519d5f3b393e7893dc28f0925443583705d67f5e2",
			"chat:0": "cbc383aa19157c6c4ac18ead95389e24c5d92739425f3fd56ced15beb5770da0",
			"chat:1": "c7e36ef7293c8020479dde0d77b1146867d1679dd815bab65d7056eab72fb903",
		},
	},
	{
		preset: "claude-opus-5",
		source: "037918157",
		hashes: {
			"terminal:0": "c347667baa1d2708168d2808dc275111e771cb11b4f659290bbf6f15ee2fc620",
			"terminal:1": "83ce965c01558ada7be983e01eb4278dcd7d2b9b0632cea6b17e2048cacfea4d",
			"app:0": "ca45c6adcca672230aed197d2cf3f6a7b51662b58a5ef5daeeaf0e463435b007",
			"app:1": "aa23a647af4690113189a3ddd9aa1a43a0f952c6495f24f50d28faeb52e1720d",
			"chat:0": "259cfbf86fec15dda1ec2f52e208e76cd0282ccb7df79ee5628c6692916cf97c",
			"chat:1": "4f87bf3b5dd6d9316d4a10eff79a941eba112da42d3bea9234d5763b11164dbe",
		},
	},
	{
		preset: "claude-opus-4-8",
		source: "037918157",
		hashes: {
			"terminal:0": "c37b4630cb74b58657db3d45903fd79c3d8d7730952b5e6583b59e0ca7613c72",
			"terminal:1": "77b043f2ce1d23512e1b7092e53da78a860cf207b978cb66e1ce916fbecf1899",
			"app:0": "89a5d36c9b827ca49dedb9363c824ab861510432f600648638ec90bf15f1c090",
			"app:1": "7f0dfdf0f48ba96ea5feba977388f76fd86e561db9f9baec3433d29668451fd6",
			"chat:0": "fd4564d6b357c604bd09ad578ac6ac99e6d2d41d3fd2a9ae2417aa9623e5421a",
			"chat:1": "b27279165288c2fab3f7416429fde5c47c6d6dc0f948bab98441b19904b8403b",
		},
	},
	{
		preset: "claude-opus-4-7",
		source: "037918157",
		hashes: {
			"terminal:0": "3ccb7ad0dc70c13686bb25b2af5bd8f7f13ab665311cd36b0a8b9ee5cd4f5e7e",
			"terminal:1": "8cfd6aa7ede40f49a673a5d1525e73ac08f6059669796291af90b64a0af0e0f7",
			"app:0": "88bbe6d928d6bbc2749838cdcd471deb1e95c2472fdae0871dad58f0e81d1d57",
			"app:1": "ce676e0fd00ff2d1be1a0d7f4aeac2912a8c38db90577195e61926f2949c3c33",
			"chat:0": "9af89ed92b26bb749ff1b2581bccd4e927004679568d548a387d9b05d0b411b0",
			"chat:1": "89a8f0cbbdb7973e5a97f10f9599ea6a3fafee28f7aa15e009c5dad16ca1ff10",
		},
	},
	{
		preset: "claude-opus-4-6",
		source: "037918157",
		hashes: {
			"terminal:0": "36b1d87fa3c5f0279f70b57c8726064a79fad20aca224daa0a2b98989dbf9542",
			"terminal:1": "486b9b35bde1904e974f624b2f970dbca47ca5436ed15eee2d2edce6652ccbff",
			"app:0": "1efe8863d164d323a2532b43a27078053d7216b0ffb97e53b5da9b62e842c978",
			"app:1": "36fa8df7c0c2c253066c98787803eb474f14053d7a1edd31ec71d69d597efd73",
			"chat:0": "6f20c603e2739a93996097d7b4f815b15345e25daa6ce1a76ed176d22853e4bb",
			"chat:1": "b6cde71437b974bc9acba7f40e9dc4fdb2ed47784effe66f8246d0afc8b48e80",
		},
	},
	{
		preset: "claude-opus-4-5",
		source: "037918157",
		hashes: {
			"terminal:0": "480d519028e44504ee99a9fae3ec5022bb8b341bc911b7cffc3ce9872ee0a6b4",
			"terminal:1": "6df67ffca4cea831d57d7d0fb533f3559ab398d1ab1938008667ac5d3b57e91b",
			"app:0": "5174591955a30212828431ddac96a94194d770d013536df5e722e15f18c7c6de",
			"app:1": "53c1cfa4238b819520e8be1b4ca92d1124064842690c15620f4d34584383155e",
			"chat:0": "8af72eabd8cf35b042b9b17f2498e2b8e426b1e69fbff2ebacc1f108eebaca25",
			"chat:1": "fa2e60c27f17afe7d667442925a1eae8e23d3f30e7349e466b45a88e1e47993e",
		},
	},
	{
		preset: "glm-5.3",
		source: "836fe1c75",
		hashes: {
			"terminal:0": "b26cecc96c19e43f56aeabe5e12dd0bfad09a942df5ed1f72c29cabbdf6fd65c",
			"terminal:1": "a7565461f8f44dd8766c8707a76d6d90884dc2d775d8783387d0961d1f301797",
			"app:0": "775018060ef47c8746fbafa39ccb0782d6339e69a8ea1c7073964b2d8f4f7f97",
			"app:1": "b236fd5afc79b8db02bd469cde01eab7c2dbc29b0c93991c73d107e16104d24f",
			"chat:0": "81eef98958e5f1e045cbb5e051fe4ac12504921fdc3d1ccc4bdfe22b385d6720",
			"chat:1": "db1545848c3051aae02ea63d1217fb2451e4986a75a8814421c395a5b65aaac0",
		},
	},
	{
		preset: "gpt-6-astra",
		source: "836fe1c75",
		hashes: {
			"terminal:0": "8d701aaaf51185f0e58a9f46fee250023a1ecd5ab2f719dfd9cff570999a2603",
			"terminal:1": "74fef7da90bd2453c3a06d19671fe87d2b62c03996372e12e604960b9215dbaf",
			"app:0": "259aeac250482c39cea51cd24b1d205889a702a4c3b813edb70870b88662d1d0",
			"app:1": "504e3d717aa3c5a59943ee04c6308a6fa78cf87f2dbae4aea4560d135e1a1cdc",
			"chat:0": "acdac728f328998430d36ada8222ba36cefad7815fefae226e5254cdce22ae41",
			"chat:1": "743cdd3465c8db9a16077585cc9fe302a239c0a6e3a9ae7c07f3e413763b9973",
		},
	},
	{
		preset: "auto",
		source: "836fe1c75",
		hashes: {
			"terminal:0": "9e34c6c265dd39259405313740111ea07ee70fbbaf1266e8facc1c13277aa47e",
			"terminal:1": "c991b0f19aea3f556a6f568aec939386342a88cb691be0543fc719ca0bed4af9",
			"app:0": "9f32cbebd0d3af15e5382d7e19f822d16396fe9eecc36277d5c380ce713f52f0",
			"app:1": "31337493a462b1a95c464022ccbe1c70b4122b20c08e7add63cb3eee2dab70ce",
			"chat:0": "99a3bd92bf618ebe45f579231618f56ec7d38454f570f47e21399e1345806887",
			"chat:1": "c9411ffb2e9cefc61dcaad56950bb07f975df4f2ac00aa19c377c7f2375e33b7",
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
			"eval-false": "14dc40087ca9465a3e546c79d793d21bf78304593744bb8beadadb40e20a441f",
			"eval-true": "4840f3464ef1cfa72ad6e6877432729ee264381804d7838026d32fd5d7352556",
			"app-eval-true": "adc615c78ebe25e760879a0705a3b09c87389473edbbee92d5a61163ef8225e7",
			"search-eval-true": "18f45a85857a07bb93e533792cb72057a694ee3a46268981d83cb572e0fc20d9",
		},
	},
	{
		modelId: "claude-fable-5.1",
		source: "037918157",
		hashes: {
			"eval-false": "15ee5994ddb50a37f6f02ab11a19cec284bfd852de8f7fec741eff2db2bbaea4",
			"eval-true": "d75a499a06bc3d2b23ed2fb01ad9e406d3ee928ac11bb9e096f6eab3c8cdb5d4",
			"app-eval-true": "f42870ec3a2f985e32ca5cd9c19abfc5f2699318ab0bd1e6e7cd841bc99dbfe8",
			"search-eval-true": "12aff76ab33c1e91fd2fce454fadae89b5afb4b2c32658e565faf97aa0a8c90e",
		},
	},
	{
		modelId: "claude-opus-4-7",
		source: "037918157",
		hashes: {
			"eval-false": "a0db1edd9607b7aaa616f0b68be0ac03d3c7b45182c8dab944dc27756047ed14",
			"eval-true": "b6fa8131dcf760847214a7b899b20bf35343535275b154c4b94bb033fb85cc80",
			"app-eval-true": "7f31e697ec72b1a212dc7548be28b29f51bfae93198fde6b14f62aee65bbc22d",
			"search-eval-true": "825afb480654eccee4654c6c3b6fd8d753a7ad3b0c93f9f3e6b980cdf2901138",
		},
	},
	{
		modelId: "glm-5.3",
		source: "836fe1c75",
		hashes: {
			"eval-false": "784b6d4e4d406d7005ffa358239fcf963d81b6eca3d5f49d52abe29e58751061",
			"eval-true": "6267c92b99f2bec0cc12623f8a684a68fbbcedfd6654feedf78c8161d597b19a",
			"app-eval-true": "1e7f704071649820f18a072c795f2e3c55092880246fa76dbd3797bee4043c8d",
			"search-eval-true": "3fe7c86a53498b8519a969ae445eefed4dfef2e7eb8291d67090e2954fdbba57",
		},
	},
	{
		// This is the GPT-6 family baseline, still shipped for Sol after Astra moved to the 6.2 core.
		modelId: "gpt-6-sol",
		source: "836fe1c75",
		hashes: {
			"eval-false": "d0abf5808cceeb76c8d79e015f4cc92de2ca8fda447561b15e77066012e5d3fe",
			"eval-true": "1dbc019b5890b7f26c7e37b8137a1c2b9b05331e4a4831bc70713de8c7bfce90",
			"app-eval-true": "8abad7625784cc9194de70ca0e6daad96b7b374e29c85a4061c62c6d08a8fe21",
			"app-eval-false": "6d3d0f7bf4f76396d19c22874f37ad05d4ebb348c18cd5a1715d05739a67cf43",
			"search-eval-true": "481ce0644f8a30725f6eb61857f8b2dbeb05d22d5e7129db8dcbc3a369bdb4c7",
			"nativebash-eval-false": "d0abf5808cceeb76c8d79e015f4cc92de2ca8fda447561b15e77066012e5d3fe",
			"nativebash-eval-true": "1dbc019b5890b7f26c7e37b8137a1c2b9b05331e4a4831bc70713de8c7bfce90",
		},
	},
	{
		modelId: "test-default-model",
		source: "836fe1c75",
		hashes: {
			"eval-false": "ef17d0122d4471733c5883fc50e8fb83088d9628b5fe6991f5616863282e508e",
			"eval-true": "8bfbd9518813d78b5fc6023e28771353b5d135631a1509853922ccdd4e2f98aa",
			"app-eval-true": "ac2bb7970f32ca363138730a49b041aa46f0d2f73ed534afd343db9d40ab03f1",
			"search-eval-true": "8e2782b891bfbfd13bbfca0648dcaff408fa483f06fa045a5543e43929592ead",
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
