// One independent engine. Only the CLI and the clock are synthetic.
import assert from "node:assert/strict";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { overrideAuthLaneBoundary } from "../../../../src/core/extensions/builtin/anthropic-subscription/auth-lane-boundary.ts";
import { prepareClaudeLogin } from "../../../../src/core/extensions/builtin/anthropic-subscription/claude-cli-linked-login.ts";
import type {
	SDKMessage,
	SdkQuery,
} from "../../../../src/core/extensions/builtin/anthropic-subscription/sdk-boundary.ts";

const [seat, endpoint, role, now] = process.argv.slice(2);
assert(seat && endpoint && now);
const agent = dirname(dirname(seat));
const file = join(seat, ".credentials.json");
const owner = role === "linked" ? { spelled: agent, resolved: agent } : undefined;
let waiting = false;
overrideAuthLaneBoundary({
	now: () => Number(now),
	readClaudeCliKeychain: async () => undefined,
	async sleep(ms) {
		if (waiting) return delay(ms);
		waiting = true;
		await fetch(endpoint + "/waiting");
	},
});

const query: SdkQuery = ({ options }) => ({
	async *[Symbol.asyncIterator]() {
		assert.equal(options?.env?.CLAUDE_CONFIG_DIR, seat);
		assert.equal(options?.env?.CLAUDE_CODE_OAUTH_TOKEN, undefined);
		const login = JSON.parse(readFileSync(file, "utf8")).claudeAiOauth;
		const response = await fetch(endpoint + "/exchange", { method: "POST", body: login.refreshToken });
		assert.equal(response.status, 200, "grant rejected");
		const temp = file + "." + process.pid;
		writeFileSync(temp, JSON.stringify({ claudeAiOauth: await response.json() }), { mode: 0o600 });
		renameSync(temp, file);
		yield { type: "result", subtype: "success", result: "ok" } as SDKMessage;
	},
	async interrupt() {},
	close() {},
});

const auth = await prepareClaudeLogin(owner, basename(seat), {
	environment: {},
	options: {},
	cwd: owner ? agent : seat,
	query,
	signal: undefined,
});
assert.equal(auth.accessToken, owner ? "renewed" : undefined);
assert.equal(await auth.loginAfterRejection(), "unchanged");
console.log(auth.credentialDigest);
