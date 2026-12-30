// senpi#10065: exactly one decision per workflow. The probe has no permissions, source
// checkout or release steps. Even if cancellation loses a race, it can only print a line.
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const windowMs = 180_000;

export async function selectPool({ eligible, requestedPool = "auto", dispatch, status, cancel, now = Date.now, sleep = delay }) {
	const hosted = (reason) => ({ pool: "hosted", reason });
	const errorKind = (error) => Number.isInteger(error?.statusCode) && error.statusCode >= 100 && error.statusCode <= 599
		? String(error.statusCode)
		: "unreadable";
	const withLastError = (reason, error) => error ? `${reason} (last status error ${errorKind(error)})` : reason;
	if (requestedPool !== "auto") return hosted(requestedPool === "hosted" ? "hosted requested" : "unknown pool");
	if (!eligible) return hosted("outside the release repository or event");
	const deadline = now() + windowMs;
	let id;
	try {
		id = await dispatch();
	} catch (error) {
		return hosted(`probe dispatch unavailable (${errorKind(error)})`);
	}
	if (!Number.isSafeInteger(id) || id <= 0) return hosted("no probe run ID");
	let lastStatusError;
	while (now() < deadline) {
		let probe;
		try {
			probe = await status(id, deadline - now());
			if (!probe || typeof probe.status !== "string") throw new Error("unreadable probe status");
		} catch (error) {
			lastStatusError = error;
			if (now() >= deadline) break;
			await sleep(Math.min(5000, deadline - now()));
			continue;
		}
		if (now() >= deadline) break;
		if (probe.status === "completed") {
			return probe.conclusion === "success"
				? { pool: "instabox", reason: withLastError(`probe ${id} completed`, lastStatusError) }
				: hosted(withLastError(`probe ${id} did not succeed`, lastStatusError));
		}
		await sleep(Math.min(5000, deadline - now()));
	}
	const timeoutReason = withLastError(`probe ${id} unavailable within three minutes`, lastStatusError);
	// Cancel only the inert run returned by our dispatch, never a run found by name or ref.
	try {
		await cancel(id);
	} catch {
		return hosted(`${timeoutReason}, cancellation unconfirmed`);
	}
	return hosted(timeoutReason);
}

async function main(env) {
	const api = async (path, method = "GET", body, timeout = 10000) => {
		const response = await fetch(`${env.GITHUB_API_URL}/repos/${env.GITHUB_REPOSITORY}/actions/${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${env.GH_TOKEN}`,
				"X-GitHub-Api-Version": "2026-03-10",
				"Content-Type": "application/json",
			},
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(Math.max(1, Math.min(timeout, 10000))),
		});
		if (!response.ok) throw Object.assign(new Error(`Probe API returned ${response.status}`), { statusCode: response.status });
		if (response.status !== 202) return response.json();
	};
	const { pool, reason } = await selectPool({
		requestedPool: env.REQUESTED_POOL,
		eligible: env.ELIGIBLE === "true",
		dispatch: async () => {
			const inputs = { tag: `probe-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`, dry_run: true, probe_only: true, pool: "auto" };
			const run = await api("workflows/build-binaries.yml/dispatches", "POST", { ref: env.GITHUB_REF_NAME, inputs });
			return run.workflow_run_id;
		},
		status: (id, remaining) => api(`runs/${id}`, "GET", undefined, remaining),
		cancel: (id) => api(`runs/${id}/cancel`, "POST"),
	});
	appendFileSync(env.GITHUB_OUTPUT, `pool=${pool}\n`);
	console.error(`Linux release runner decision: ${pool}; reason: ${reason}.`);
	console.log(`## Linux release runners\n\n**${pool}** — ${reason}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.env);
