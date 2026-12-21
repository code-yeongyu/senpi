// Read jobs and steps out of a GitHub Actions workflow's text, and evaluate the `${{ }}` expressions a job's `if:` and
// `timeout-minutes:` use, so a test can check what a dispatch actually runs instead of pinning expression text.

/** The text of one job, from its `  <name>:` line to the next job. */
export function workflowJob(workflow, name) {
	const match = workflow.match(new RegExp(`\\n  ${name}:\\n[\\s\\S]*?(?=\\n  [A-Za-z][\\w-]*:\\n|$)`));
	if (!match) throw new Error(`no job ${name}`);
	return match[0];
}

/** Every step of a job as `{name, text}`; comment-only lines are dropped and trailing blank lines trimmed. */
export function jobSteps(job) {
	const body = job.slice(job.indexOf("\n    steps:\n"));
	return body
		.split(/\n(?= {6}- )/)
		.slice(1)
		.map((raw) => {
			const text = raw
				.split("\n")
				.filter((line) => !/^\s*#/.test(line))
				.join("\n")
				.trimEnd();
			return { name: text.match(/^ {6}- name: (.*)$/m)?.[1] ?? "", text };
		});
}

export function jobStep(job, name) {
	const step = jobSteps(job).find((candidate) => candidate.name === name);
	if (!step) throw new Error(`no step ${name}`);
	return step.text;
}

/** The expression inside a job-level `<key>: ${{ ... }}` line. */
export function jobExpression(job, key) {
	const match = job.match(new RegExp(`\\n    ${key}: \\$\\{\\{ (.*) \\}\\}\\n`));
	if (!match) throw new Error(`no ${key} expression`);
	return match[1];
}

const TOKEN = /\s*(\(|\)|,|&&|\|\||==|!=|!|'(?:[^']|'')*'|-?\d+(?:\.\d+)?|[A-Za-z_][\w.-]*\(\)|[A-Za-z_][\w.-]*\(|[A-Za-z_][\w.-]*)/y;

function tokenize(source) {
	const tokens = [];
	TOKEN.lastIndex = 0;
	while (TOKEN.lastIndex < source.length) {
		if (/^\s*$/.test(source.slice(TOKEN.lastIndex))) break;
		const start = TOKEN.lastIndex;
		const match = TOKEN.exec(source);
		if (!match) throw new Error(`cannot read the expression at ${source.slice(start)}`);
		tokens.push(match[1]);
	}
	return tokens;
}

const truthy = (value) => !(value === false || value === null || value === 0 || value === "" || Number.isNaN(value));
const toNumber = (value) =>
	value === null ? 0 : typeof value === "boolean" ? Number(value) : typeof value === "string" ? (value.trim() === "" ? 0 : Number(value)) : value;

/** GitHub's loose `==`: strings compare case-insensitively, mixed types compare as numbers. */
function looseEqual(left, right) {
	if (typeof left === "string" && typeof right === "string") return left.toLowerCase() === right.toLowerCase();
	if (typeof left === typeof right) return left === right;
	return toNumber(left) === toNumber(right);
}

/**
 * Evaluate a GitHub Actions expression over `context` (`{inputs, needs, ...}`); a missing property reads as null.
 * Supports what job conditions use: `&&`, `||`, `!`, `==`, `!=`, parentheses, literals, `always()`, `format()`.
 */
export function evaluateExpression(source, context) {
	const tokens = tokenize(source);
	let index = 0;
	const peek = () => tokens[index];
	const take = () => tokens[index++];
	const primary = () => {
		const token = take();
		if (token === "(") {
			const value = or();
			if (take() !== ")") throw new Error(`unbalanced parentheses in ${source}`);
			return value;
		}
		if (token === "always()") return true;
		if (token.endsWith("()")) throw new Error(`unsupported function ${token}`);
		if (token.endsWith("(")) {
			if (token !== "format(") throw new Error(`unsupported function ${token})`);
			const args = [or()];
			while (peek() === ",") {
				take();
				args.push(or());
			}
			if (take() !== ")") throw new Error(`unbalanced parentheses in ${source}`);
			const [template, ...values] = args;
			return String(template).replace(/\{(\d+)\}/g, (_match, index) => String(values[Number(index)] ?? ""));
		}
		if (token.startsWith("'")) return token.slice(1, -1).replaceAll("''", "'");
		if (/^-?\d/.test(token)) return Number(token);
		if (token === "true" || token === "false") return token === "true";
		if (token === "null") return null;
		return token.split(".").reduce((value, key) => (value && typeof value === "object" && key in value ? value[key] : null), context);
	};
	const comparison = () => {
		const left = primary();
		if (peek() === "==" || peek() === "!=") {
			const negate = take() === "!=";
			return looseEqual(left, primary()) !== negate;
		}
		return left;
	};
	const unary = () => (peek() === "!" ? (take(), !truthy(unary())) : comparison());
	const and = () => {
		let value = unary();
		while (peek() === "&&") {
			take();
			const right = unary();
			value = truthy(value) ? right : value;
		}
		return value;
	};
	const or = () => {
		let value = and();
		while (peek() === "||") {
			take();
			const right = and();
			value = truthy(value) ? value : right;
		}
		return value;
	};
	const value = or();
	if (index !== tokens.length) throw new Error(`unexpected ${tokens[index]} in ${source}`);
	return value;
}

export const isTruthy = truthy;

/** Resolve a literal or expression-valued runs-on label from a parsed workflow job. */
export function runnerFor(job, context) {
	const runner = job["runs-on"];
	const expression = runner.match(/^\$\{\{(.+)\}\}$/s);
	return expression ? evaluateExpression(expression[1], context) : runner;
}

/**
 * The runner contexts a job's `runs-on` is resolved in: this repository's push, dispatch and schedule runs, a pull
 * request from a branch of this repository, and a pull request from a fork. Only the fork pull request is untrusted:
 * the public repository runs its jobs on InstaBox for the first four and on GitHub-hosted runners for the last.
 */
export const REPOSITORY = "code-yeongyu/senpi";
export const RUNNER_CONTEXTS = {
	push: { event_name: "push", repository: REPOSITORY, event: {} },
	workflow_dispatch: { event_name: "workflow_dispatch", repository: REPOSITORY, event: { inputs: {} } },
	schedule: { event_name: "schedule", repository: REPOSITORY, event: {} },
	"same-repository pull request": {
		event_name: "pull_request",
		repository: REPOSITORY,
		event: { pull_request: { head: { repo: { full_name: REPOSITORY, fork: false } } } },
	},
	"fork pull request": {
		event_name: "pull_request",
		repository: REPOSITORY,
		event: { pull_request: { head: { repo: { full_name: "someone/senpi", fork: true } } } },
	},
};

/**
 * The macOS and Windows runner switch (senpi#3457): a job that needs macOS or Windows runs on macos-latest /
 * windows-latest unless the repository variable (or the run's dispatch input) names another pool, and only for a
 * trusted run; a fork pull request always stays GitHub-hosted. Each list is the labels the variable may hold.
 */
export const PLATFORM_SWITCHES = {
	"macos-latest": {
		variable: "SENPI_MACOS_RUNNER",
		input: "macos_runner",
		labels: ["instabox-macos", "blacksmith-6vcpu-macos-15", "blacksmith-6vcpu-macos-26"],
	},
	"windows-latest": {
		variable: "SENPI_WINDOWS_RUNNER",
		input: "windows_runner",
		labels: ["blacksmith-4vcpu-windows-2025", "blacksmith-8vcpu-windows-2025"],
	},
};

/** The expression a job's runs-on uses to read the switch for `hosted` (`macos-latest` or `windows-latest`). */
export const switchExpression = (hosted) =>
	`(github.event.inputs.${PLATFORM_SWITCHES[hosted].input} || vars.${PLATFORM_SWITCHES[hosted].variable})`;

/** The InstaBox CI labels (https://instabox.sh/docs/use-cases/ci): Linux sizes. */
const INSTABOX_LINUX = /^instabox-(small|medium|large)$/;

/** True when `runs-on` resolves to a Linux runner (GitHub-hosted Ubuntu or an InstaBox Linux size) in every context. */
export function alwaysLinux(job, matrix = {}) {
	return Object.values(RUNNER_CONTEXTS).every((github) => {
		const label = runnerFor(job, { github, matrix });
		return /^ubuntu-/.test(label) || INSTABOX_LINUX.test(label);
	});
}
