import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Measurement, PathDefinition, Sample } from "../path.ts";
import { shows } from "../steps.ts";
import type { OmoTerminal } from "../terminal.ts";

const EDIT = { categories: { quick: { model: "mock/mock-model" } } } as const;
const RELOADED = "Reloaded keybindings, extensions";
const KEYS = "abcdefghijklmnopqrstuvwxyz";
/** Ten characters a second, a fast typist. */
const KEY_INTERVAL_MS = 100;
const LAST_KEY = ".";

/** The file with the edit in it. omo adds a migration marker at startup; losing it would cost a second reload. */
function edited(config: string): string {
	const current: object = JSON.parse(readFileSync(config, "utf8"));
	return JSON.stringify({ ...current, ...EDIT });
}

/** Types until `end` resolves and returns how many characters that were. */
async function typeUntil(omo: OmoTerminal, end: Promise<number>): Promise<number> {
	for (let typed = 0; ; typed++) {
		const ended = await Promise.race([end, Bun.sleep(typed === 0 ? 0 : KEY_INTERVAL_MS)]);
		if (ended !== undefined) return typed;
		omo.type(KEYS.charAt(typed % KEYS.length));
	}
}

async function reload(sample: Sample): Promise<Measurement> {
	const config = join(dirname(sample.cwd), ".omo", "omo.jsonc");
	mkdirSync(dirname(config), { recursive: true });
	writeFileSync(config, "{}");
	const omo = sample.open();
	await omo.ready();
	await omo.idle();
	await omo.quiet();
	const text = edited(config);
	const from = omo.mark();
	const savedAt = performance.now();
	writeFileSync(config, text);
	const reloaded = omo.waitFor("the finished reload", shows(RELOADED));
	const typed = await typeUntil(omo, reloaded);
	const wallMs = (await reloaded) - savedAt;
	omo.type(LAST_KEY);
	let composer = "";
	await omo.waitFor("a character typed after the reload", (screen) => {
		composer = screen.editor()?.slice(1).trim() ?? "";
		return composer.endsWith(LAST_KEY);
	});
	return omo.measure(from, [wallMs], { keysTyped: [typed], keysLost: [typed + LAST_KEY.length - composer.length] });
}

export const path: PathDefinition = {
	id: "reload",
	rank: 16,
	ranked: "Config reload",
	action:
		"Save omo.jsonc while typing: file written until the screen reports the finished reload; keysLost counts the characters typed meanwhile that never show",
	run: (session) => session.sample({ variant: "user-config" }, reload),
};
