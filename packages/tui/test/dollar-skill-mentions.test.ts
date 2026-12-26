import assert from "node:assert";
import { describe, it } from "node:test";
import { CombinedAutocompleteProvider } from "../src/autocomplete.ts";
import { findDollarSkillMentions } from "../src/dollar-invocation-autocomplete.ts";

const knownSkills = new Set(["debugging", "frontend"]);

describe("findDollarSkillMentions", () => {
	it("finds every boundary token that names a known skill", () => {
		const line = "fix $debugging then $frontend please";

		assert.deepStrictEqual(findDollarSkillMentions(line, knownSkills), [
			{ start: 4, end: 14, name: "debugging" },
			{ start: 20, end: 29, name: "frontend" },
		]);
	});

	it("resolves the explicit skill namespace and keeps the whole token", () => {
		assert.deepStrictEqual(findDollarSkillMentions("$skill:debugging go", knownSkills), [
			{ start: 0, end: 16, name: "debugging" },
		]);
	});

	it("leaves unknown, shell-style, positional, and embedded dollars plain", () => {
		const line = "echo $HOME $1 $missing a$debugging $debugging-x";

		assert.deepStrictEqual(findDollarSkillMentions(line, knownSkills), []);
	});

	it("does not mention anything when no skills are loaded", () => {
		assert.deepStrictEqual(findDollarSkillMentions("$debugging", new Set()), []);
	});
});

describe("CombinedAutocompleteProvider.getMentionRanges", () => {
	it("maps the command list's skill entries onto mention ranges", () => {
		const provider = new CombinedAutocompleteProvider(
			[
				{ name: "model", description: "Select a model" },
				{ name: "skill:debugging", description: "Debug runtime failures" },
			],
			"/tmp",
		);

		assert.deepStrictEqual(provider.getMentionRanges("$model $debugging"), [{ start: 7, end: 17 }]);
	});

	it("resolves each provider against its own command list", () => {
		const debugging = new CombinedAutocompleteProvider([{ name: "skill:debugging" }], "/tmp");
		const frontend = new CombinedAutocompleteProvider([{ name: "skill:frontend" }], "/tmp");

		assert.deepStrictEqual(debugging.getMentionRanges("$debugging $frontend"), [{ start: 0, end: 10 }]);
		assert.deepStrictEqual(frontend.getMentionRanges("$debugging $frontend"), [{ start: 11, end: 20 }]);
		assert.deepStrictEqual(debugging.getMentionRanges("$debugging $frontend"), [{ start: 0, end: 10 }]);
	});

	it("keeps mention ranges in step with suggestions after the caller's array changes", async () => {
		const commands = [{ name: "skill:debugging", description: "Debug runtime failures" }];
		const provider = new CombinedAutocompleteProvider(commands, "/tmp");
		assert.deepStrictEqual(provider.getMentionRanges("$later"), []);

		commands.push({ name: "skill:later", description: "Added after construction" });
		const suggestions = await provider.getSuggestions(["$lat"], 0, 4, { signal: new AbortController().signal });
		const suggestsLater = suggestions?.items.some((item) => item.value === "$later") ?? false;

		assert.strictEqual(provider.getMentionRanges("$later").length > 0, suggestsLater);
	});
});
