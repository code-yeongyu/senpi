import { evaluate } from "./evaluate.ts";
import { noticeText } from "./notice-text.ts";
import { bashCommandRequests, UNPARSED_BASH_PREFIX } from "./parsers.ts";
import type { Rule } from "./types.ts";

/** What senpi compares with a bash rule when the command that `pattern` names runs, each wildcard replaced by `fill`. */
function comparedWith(pattern: string, fill: string): string[] {
	const command = pattern.replace(/[*?]+/g, fill).trim();
	return command === "" ? [] : bashCommandRequests(command).flatMap((request) => request.patterns);
}

/**
 * The notice for a bash deny or ask that names an option, an argument or a path. Such a rule is compared with the
 * shortened command (`rm -rf x` is `rm`), so it matches nothing. The function that shortens commands answers both
 * questions: whether the rule can match, and which spelling does.
 */
export function bashRuleNotice(rule: Rule): string | undefined {
	if (rule.permission !== "bash" || rule.action === "allow") return undefined;
	const named = comparedWith(rule.pattern, "");
	const targets = [...named, ...comparedWith(rule.pattern, "x")];
	if (targets.some((target) => evaluate("bash", target, [rule]) === rule)) return undefined;
	// No guess where the pattern begins with a wildcard, or where the command it names can't be read as one.
	const readable = !/^\s*[*?]/.test(rule.pattern) && !named.some((target) => target.startsWith(UNPARSED_BASH_PREFIX));
	const command = readable ? named[0] : undefined;
	// Never the rule itself: its text can hold a path of the person's home or a secret argument.
	const why = "may not be in effect: it names more than the command, and senpi compares the command itself.";
	if (command === undefined) return `A bash rule ${why}`;
	const name = noticeText(command);
	return `A bash rule for "${name}" ${why} Write "${name} *" instead; it also covers every other ${name}.`;
}
