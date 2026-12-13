import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { HostChildIdentity, observeProcess } from "../../src/modes/rpc/host-child-identity.ts";
import { resolvePidFileOwnership } from "../../src/modes/rpc/host-ensure-stop.ts";
import { readProcessIdentity, readProcessStartTime } from "../../src/utils/process-identity.ts";

if (process.platform === "linux") {
	// No libproc here. Falling back to the working system ps would incorrectly prove this live pid.
	assert.equal((await readProcessIdentity(process.pid, "darwin")).kind, "error");
	assert.equal((await observeProcess(process.pid, "darwin")).kind, "unknown");
} else {
	const before = Math.floor(Date.now() / 1000) * 1000;
	const child = spawn("/bin/cat", [], { stdio: ["pipe", "ignore", "ignore"] });
	const exited = once(child, "exit");
	try {
		assert.ok(child.pid);
		for (const pid of [process.pid, child.pid]) {
			const processStartTime = await readProcessStartTime(pid);
			assert.ok(processStartTime);
			if (pid === child.pid) {
				const start = Date.parse(processStartTime);
				assert.ok(start >= before && start <= Date.now(), processStartTime);
			}
			assert.equal(await resolvePidFileOwnership({ pid, processStartTime }), "owns");
			assert.equal(await resolvePidFileOwnership({ pid, processStartTime: new Date(0).toISOString() }), "gone");
			assert.equal(await resolvePidFileOwnership({ pid, processStartTime: null }), "unknown");
		}
		const identity = new HostChildIdentity(child.pid);
		assert.equal(await identity.presence(), "ours");
		assert.equal(await new HostChildIdentity(process.pid).presence(), "gone");
		assert.deepEqual(await observeProcess(child.pid), {
			kind: "present",
			ppid: process.pid,
			osStart: await identity.osStart(),
		});
	} finally {
		child.stdin.end();
		await exited;
	}
	assert.equal(await readProcessStartTime(child.pid), undefined);
}
console.log("verified");
