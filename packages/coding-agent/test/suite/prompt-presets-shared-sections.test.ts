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
			"terminal:0": "2f02b66a3096e3044b0a16719fe7a913015a98fa626162c13399db5710bdaf2f",
			"terminal:1": "d783b6158fc060ac6f37c0061908aa4ddc5274d5fd6edb836b0cb8c593e5df81",
			"app:0": "ae05f9d8b392105991415b3dfa32c040d62f2daa9c8a10ecebefdc120a5b6742",
			"app:1": "b51054873c3c3f50f99888478f6a643412603df934d9b57d1c8ac621373c5ebb",
			"chat:0": "306e67e93fdb10313cb6a54b1ba0b3a072fd191752f0f804b97aa13649da7d9d",
			"chat:1": "9f8341f320b451d333d81e2f1e70a650c0177cf59cd6525068b8848531a7d747",
		},
	},
	{
		preset: "claude-fable-5-1",
		source: "037918157",
		hashes: {
			"terminal:0": "f9f8a5696eb580f39eecea52da03f2f09aecc3e950242091c8617106383458ff",
			"terminal:1": "f96e821c9f571d432c23673cb1c7de01a2e59745edc8077e53996c9ab1f6da14",
			"app:0": "0275ee5905d083d5cf6a187977164cb381616f9b5ba129fea696566c52ee2407",
			"app:1": "17dfc56714ce74c67c5907e8630579dda1ce959be1dec9eea7e18a9951485a41",
			"chat:0": "366ccce4162ece1611f803f4246690d31254b116e6d464f43da46364e2ed7940",
			"chat:1": "56763be3eef53f09bcd8fa1d3b0061c91f5e55f570237ef65e631f1690c18c07",
		},
	},
	{
		preset: "claude-fable-5-2",
		source: "037918157",
		hashes: {
			"terminal:0": "6c864831c20bcea42ba27eef6adbd68239d7085abb55e9bd559c885d9d0422bc",
			"terminal:1": "5b0b3100137031539e8a524e96eb3b30a92c0ad24ab1c22432b69d500f77500e",
			"app:0": "a4480730fb4b2d3d03a2a600e3fec68775fa61222f5c0d1d5bb3a16a979a0bfc",
			"app:1": "39c4fa2324cf1e7210d3205d43d4279e0407fc0426e1b8141e6fe28dfa11dbff",
			"chat:0": "91f6ae338e6519bc738c815d83e4e94e2cf2f2dc2f62ff15bcf725cc150d9ad8",
			"chat:1": "b054f7514f1d62f58f9ad74d606e6cf9bd653f3e522c20a7af52b79bcf17cfa2",
		},
	},
	{
		preset: "claude-opus-5-5",
		source: "037918157",
		hashes: {
			"terminal:0": "9377b50df2e09366af08c9925878dd8b1524f029a933fef2175ba7c89935b989",
			"terminal:1": "a5bc6513ccf11ed16cf0aa7f75804210e536418026c95b392c42d07753bda4e2",
			"app:0": "8f0da9b2bc87fe3194463b2af079377657d04bd0636dd0d39caea7860f5b7b41",
			"app:1": "5f2b68879b57e1e7f59a2600c30296b8cbaa75e15e5d2265b07f971f611fd908",
			"chat:0": "6d99d7300e3247491f8ea4a83eaa6b85d41495d38e67176bac05b9d4157e375a",
			"chat:1": "0056eac0dc67478df0562c8a9db3a7493e78cf60c61da7d39c4275ba767a2190",
		},
	},
	{
		preset: "claude-opus-5",
		source: "037918157",
		hashes: {
			"terminal:0": "f67118f202f71d4c7ae55d142c8bd2f863e910529817d39e86540d19c934107e",
			"terminal:1": "0cff6df552ae5526b0337aa05fe381028695ed56999a0c86d3a44698a38a3ddd",
			"app:0": "b6026c516473848a61ae989b3f2fb371485d289bbe887562817faef7d5b9921f",
			"app:1": "eb77712fd02e5e321ea7bf48eef0cf43b7d328519f9090dc9bf78f45ef5a4890",
			"chat:0": "f58de0a9154614f8d13f5ad6c6ae4cb4770ddfa3df87a57e4e4d4b0268b47767",
			"chat:1": "c1e142ec194d8389f652f040271b2c1e60136858a8c49bcccd76ff5a1e1db84e",
		},
	},
	{
		preset: "claude-opus-4-8",
		source: "037918157",
		hashes: {
			"terminal:0": "47dafa63df2de859d6029cd8467cac207182506a3ecc1fb7909657adca230278",
			"terminal:1": "c8fc21e8a2cca5f5d22c0ed39a454819577a8ae61379ecfe95ad2d6f664cf2b3",
			"app:0": "c5394a5c861eaabb84fde296153056de29d2406d023600fabd6e7fdeabe5e737",
			"app:1": "ee62f16b6279e86169a96510461fab2682d2c3b3d3df7d43e12f46a9a4a5912f",
			"chat:0": "b4bfcce314227f051e7f9bfaeda9aead90a85c121ed6a7953921c88b5ba011e9",
			"chat:1": "761cd874b9c1956c4c11e4f23d8c10f13e6efd311f65425427706fc1b8a73080",
		},
	},
	{
		preset: "claude-opus-4-7",
		source: "037918157",
		hashes: {
			"terminal:0": "11cc1fd2d2ee9a3339c009b916a2a86debf514c489a36db3241e536afcff3d9c",
			"terminal:1": "a0e9555b6c072e917a361dc64391a62d13c5711c854b3cdcb537d4fbc0578e43",
			"app:0": "b5e586db13d5a62575cfe8e580829f9aea3eb301afa087986b294ad16862b008",
			"app:1": "a293efeaf42655ceae0d595df1b9a2156e8d0041b3753197e59e09928eb48788",
			"chat:0": "d0a1bd4c0b08e111412cd1dc38da33549e6a417dd6737f4c053be7615a4baeaf",
			"chat:1": "9df0aa606dee147a37a7281926ca6ffb8fe314efb18e83f0f0ece83ef1ed3623",
		},
	},
	{
		preset: "claude-opus-4-6",
		source: "037918157",
		hashes: {
			"terminal:0": "424f268c3c22199f58be09b7120f43045984d68c833d1027886b77a7c13f383b",
			"terminal:1": "3cb9c1eebb0a47372b9e225af82089588a80041a07ad1b7976f86224d88e3246",
			"app:0": "385577361ba471acd71141f8fa337c3e1ff39d64aff7c99bb62dd54d109f6d84",
			"app:1": "d36e232e2f32c5ba4342ca2dee2808e4c14861b370ca08ad98148e05f9b0de3c",
			"chat:0": "f77c79276afa1c7f847e14c2bedab7b6761e20166d9c5a0abdb482a32aa97417",
			"chat:1": "c2229f0134386dbe757553120af47d40b412944ddc73eff9dd1469ba38637489",
		},
	},
	{
		preset: "claude-opus-4-5",
		source: "037918157",
		hashes: {
			"terminal:0": "f2accb3fdc8e1b7b690162831792cc49ab326defea177f222c5eee2442addb34",
			"terminal:1": "19e63f4cd39b8692410848d2748b9421577e4d02303f836224223cd641e6d185",
			"app:0": "4c1646a72b4f2775e61d42d34cf0640bcca7ab79137d6eb47bdefb7a3d3af3f3",
			"app:1": "5e66792eab7dc81007f2561aebafe6049fe5e66ac454a4289d134db619c992c4",
			"chat:0": "6983b1f187d5741a750ca9820ebbb197e8323678aa1f38a7e95150da140ff7ec",
			"chat:1": "7c19d259ed1921e61009385ad865f717d6c44def2b6d0319effa33693688a7f9",
		},
	},
	{
		preset: "glm-5.3",
		source: "836fe1c75",
		hashes: {
			"terminal:0": "3fc24c22847c60c2c6012f7a59ac54e2d162f8babfa93417cf6d9ba1020789fc",
			"terminal:1": "c6464c21ba17652d1fc1da9e98e30d8181716f9f8c1185fae567709da688c6e5",
			"app:0": "e6881d951bb37539d2833754afea4751f3d24e2d83fb13a15cf0fff1226ab635",
			"app:1": "b632fe4f41c2019651aa4a0d659fc13340298e2a49eac5f11a3241616fa0fbaf",
			"chat:0": "a66824895396cccf1ca4542e5b6c8005f5383186b63ef6fb804345b8756e6786",
			"chat:1": "5e655bbc03fd88a2a21a1824652210b0d57391bb8ee7ee68d8cc534fb0ea9f14",
		},
	},
	{
		preset: "gpt-6-astra",
		source: "836fe1c75",
		hashes: {
			"terminal:0": "5873caefe2c83bfd47bce8a7c524c5c83c3ec1c8e2ad28e5d76c8bf8a124fc0f",
			"terminal:1": "e47e90fd7d53bf21df1ef5162b20abb601e4a292432f1e25c3e39cd526541343",
			"app:0": "7e99e0024e15d06d145d49124cc61a16f04f8fee75e5fcbe05e0f488cefce289",
			"app:1": "b8501dde39b7b8647a087b0dfc3627c530397abb7a9720c92172bdc3d1f053b9",
			"chat:0": "515a927eb3ff81763199fa21873084b406244e3abaa8db6ff32b2b7a642da4b2",
			"chat:1": "8dbf1abaf4c166b07f13a7e67d6ece25b10b7f41192407ab22d8aca73f784eb9",
		},
	},
	{
		preset: "auto",
		source: "836fe1c75",
		hashes: {
			"terminal:0": "0a06dc0d38e7a346e4f918f060aadaad147e872caa7c180afc2882c3c3a8704f",
			"terminal:1": "e957bc14b67d0aa5c773031ee6323704e47b8df30eec00359a05a96f5f98fc57",
			"app:0": "e6c4cfd589240c9345bdb44ec4e725fc2dd7436d7b541231b17b67737dfe3b01",
			"app:1": "7f60dbbbaa20cf84ae3981c35e893a97c4c0fccb13862bd685f7318a9c94d96e",
			"chat:0": "f572322fad90d167b7596e650e86c92ab4b15d87733fa36537591035e039aff7",
			"chat:1": "f40841538140981a9bc4bd45e54b892f5b74807016324d42be39ac53f5f9ae3d",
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
			"eval-false": "5a4f7e2f50ac35e154e251cbb99947a0fc3f7505bea2a8d5931bdf2315cef389",
			"eval-true": "cc96c1382766d8e94fe5eff70cabdfee33bcb2e1a7669451b954e08c6021ba9f",
			"app-eval-true": "f8fb0786e545ac3a08683900cc61f5df3418cfd0bfa81cedf65f2b8c192d1663",
			"search-eval-true": "bbdf7080150c1eb0f8dc1db4ac926940b2e10bf8250189962017821eea9ab0cf",
		},
	},
	{
		modelId: "claude-fable-5.1",
		source: "037918157",
		hashes: {
			"eval-false": "683eb258bdb619030672b9eae1aa7aa51c87fadf198c6b7475abed34936d5982",
			"eval-true": "7584e608b0a8cd40dfad9b26e41d1278cfd0101f262e8f9a15f023097eb54adb",
			"app-eval-true": "ff86ef6a8910970a006313c1470f10f71b8ea38260d53f507f323de18d9dc20e",
			"search-eval-true": "23749c7ab39c8b6a76d703d922474bb09093729f95074e09951c80fed697b98d",
		},
	},
	{
		modelId: "claude-opus-4-7",
		source: "037918157",
		hashes: {
			"eval-false": "0c5e59eb183e0306198ebe9029d318a8e67206cb0deae0630738b6091809cdbd",
			"eval-true": "4b9a4f2f9964399b719704f4ec04c11dba04d38f479f642fdbbf243c8c635d5f",
			"app-eval-true": "06ded351e01d0acd0f3d197681037a988d93dc02e9d6c23ecb5bd9cc0e2aa494",
			"search-eval-true": "edbdad6043cee50241ee99a17a7c10bbaa429835c8b5b2f86c3b372cd32ae16a",
		},
	},
	{
		modelId: "glm-5.3",
		source: "836fe1c75",
		hashes: {
			"eval-false": "88a784bbd230df3a329479bfd870e2d8daf920af62ecef151afd1f602d34631c",
			"eval-true": "aa7db9f7d1671dee30ca9c82864908028d47dc91f08324b090dc4df6db217c45",
			"app-eval-true": "dab588da54f6ce71996dcdf1408771b26b5eb585432d070b64fe7d5a34935b5f",
			"search-eval-true": "02a221ce2cd5588fab4062c834ccbb847610dac912c9e29df41670a63d967673",
		},
	},
	{
		// This is the GPT-6 family baseline, still shipped for Sol after Astra moved to the 6.2 core.
		modelId: "gpt-6-sol",
		source: "836fe1c75",
		hashes: {
			"eval-false": "70adfa89c4c055bf033274a3dadff059356d8238f0389df166dc1472083f8040",
			"eval-true": "9eec5f76aad0b5165c7905072564387f056f512a0c73980ff10023208e8831bd",
			"app-eval-true": "24c33b4804b312be7350b8643248920d0704fb92a5348178729e9f72b85b12dc",
			"app-eval-false": "a3721b6209d47ba3470cfc37a67bbb9c0bef71f203053de9133388a8831cc974",
			"search-eval-true": "2d2bcdf07027675c653a433ef570131261c7ec07f74f0216a12806d72b315ad6",
			"nativebash-eval-false": "70adfa89c4c055bf033274a3dadff059356d8238f0389df166dc1472083f8040",
			"nativebash-eval-true": "9eec5f76aad0b5165c7905072564387f056f512a0c73980ff10023208e8831bd",
		},
	},
	{
		modelId: "test-default-model",
		source: "836fe1c75",
		hashes: {
			"eval-false": "d5b7c7b6aa634d9ff5a8952074a12f0e362a624b8f5b6ac33bd5976ea7a9eafb",
			"eval-true": "40fe0bbfd31c1c266a2277ac4d2872efe8c512cd0ec14cae828b107243324382",
			"app-eval-true": "931a3d407f0a81d33b79423cc7ef92e9a53169883c44b2d4a36d0e939b305ef5",
			"search-eval-true": "cb681aae8e81559536665e7fb59dfbfaef3781d489d380ae75a392b85d0266f5",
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
