import { describe, expect, it } from "vitest";
import { pythonDeathReason } from "../src/kernels/py/death-reason.ts";
import { describeCgroupLimit, describeDarwin, describeLinux } from "../src/kernels/shared/host-memory-state.ts";

describe("pythonDeathReason", () => {
	it("names the prelude's parent watch when it stopped the kernel itself", () => {
		const stderr = "warning: x\n[senpi] parent watch: its host process 41 is gone; stopping the kernel\n";
		expect(pythonDeathReason(stderr, { code: null, signal: "SIGKILL" })).toBe(
			"senpi's parent watch stopped it (its host process 41 is gone; stopping the kernel)",
		);
	});

	it("is the exit status with the last memory reading otherwise", () => {
		expect(
			pythonDeathReason("", { code: null, signal: "SIGKILL" }, { liveBytes: 3 * 1024 ** 3, measure: "heap" }),
		).toBe("signal 9 (its last reading was 3 GB live after GC)");
		expect(pythonDeathReason("", { code: 1, signal: null })).toBe("exit code 1");
	});
});

describe("host memory state", () => {
	it("reads the macOS pressure level and swap in use", () => {
		const sysctl = "4\ntotal = 73728.00M  used = 70041.25M  free = 3686.75M  (encrypted)\n";
		expect(describeDarwin(sysctl)).toBe("system memory pressure critical, swap used 68.4 GB");
		expect(describeDarwin("1\ntotal = 0.00M  used = 0.00M  free = 0.00M\n")).toBe(
			"system memory pressure normal, swap used 1 MB",
		);
		expect(describeDarwin("")).toBeUndefined();
	});

	it("reads Linux available memory and swap in use", () => {
		const meminfo = [
			"MemTotal:       16384000 kB",
			"MemAvailable:     409600 kB",
			"SwapTotal:       2097152 kB",
			"SwapFree:         524288 kB",
		].join("\n");
		expect(describeLinux(meminfo)).toBe("400 MB of 15.6 GB memory available, swap used 1.5 GB");
		expect(describeLinux("MemTotal: 1 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB")).toBeUndefined();
	});

	it("names the cgroup limit with the least room left, own or above, and the kills under it", async () => {
		const files: Record<string, string> = {
			"/proc/self/cgroup": "0::/lanes/one\n",
			"/sys/fs/cgroup/lanes/memory.max": `${6 * 1024 ** 3}\n`,
			"/sys/fs/cgroup/lanes/memory.current": `${5.5 * 1024 ** 3}\n`,
			"/sys/fs/cgroup/lanes/memory.events": "low 0\noom 2\noom_kill 2\noom_group_kill 0\n",
			"/sys/fs/cgroup/lanes/one/memory.max": "max\n",
			"/sys/fs/cgroup/lanes/one/memory.current": "1048576\n",
			"/sys/fs/cgroup/lanes/one/memory.events": "oom_kill 0\n",
		};
		const read = async (path: string): Promise<string> => {
			const text = files[path];
			if (text === undefined) throw new Error(`ENOENT ${path}`);
			return text;
		};
		expect(await describeCgroupLimit(read)).toBe(
			"5.5 GB of the 6 GB cgroup memory limit in use, out-of-memory kills under it so far: 2",
		);
		files["/sys/fs/cgroup/lanes/one/memory.max"] = `${64 * 1024 ** 2}\n`;
		expect(await describeCgroupLimit(read)).toBe("1 MB of the 64 MB cgroup memory limit in use");
	});

	it("says nothing of a limit when no group has one, or under cgroup v1", async () => {
		const read = async (path: string): Promise<string> => (path === "/proc/self/cgroup" ? "0::/\n" : "max\n");
		expect(await describeCgroupLimit(read)).toBeUndefined();
		expect(await describeCgroupLimit(async () => "4:memory:/docker/x\n")).toBeUndefined();
	});
});
