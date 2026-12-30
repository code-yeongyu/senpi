// senpi#10065: exactly one decision per workflow. The probe has no permissions, source
// checkout or release steps. Even if cancellation loses a race, it can only print a line.
import { appendFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const windowMs = 180_000;

export async function selectPool({ eligible, requestedPool = "auto", dispatch, status, cancel, now = Date.now, sleep = delay }) {
	const hosted = (reason) => ({ pool: "hosted", reason });
	if (requestedPool !== "auto") return hosted(requestedPool === "hosted" ? "hosted requested" : "unknown pool");
	if (!eligible) return hosted("outside the release repository or event");
	const deadline = now() + windowMs;
	let id;
	try {
		id = await dispatch();
		if (!Number.isSafeInteger(id) || id <= 0) return hosted("no probe run ID");
		while (now() < deadline) {
			const { status: state, conclusion } = await status(id, deadline - now());
			if (now() >= deadline) break;
			if (state === "completed") {
				return conclusion === "success"
					? { pool: "instabox", reason: `probe ${id} completed` }
					: hosted(`probe ${id} did not succeed`);
			}
			await sleep(Math.min(5000, deadline - now()));
		}
	} catch {
		if (!id) return hosted("probe dispatch unavailable");
	}
	// Cancel only the inert run returned by our dispatch, never a run found by name or ref.
	try {
		await cancel(id);
	} catch {
		return hosted(`probe ${id} unavailable, cancellation unconfirmed`);
	}
	return hosted(`probe ${id} unavailable within three minutes`);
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
		if (!response.ok) throw new Error(`Probe API returned ${response.status}`);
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
	console.log(`## Linux release runners\n\n**${pool}** — ${reason}.`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main(process.env);
