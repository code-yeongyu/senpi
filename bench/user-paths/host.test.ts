import { describe, expect, test } from "bun:test";
import { hostOf } from "./host.ts";

describe("hostOf", () => {
	test("names the host by class, size, architecture and kernel, never by machine name", () => {
		const host = hostOf({
			cpuCount: 8,
			memoryBytes: 8 * 1024 ** 3,
			arch: "x86_64",
			system: "Linux",
			kernel: "6.1.190+",
			cpu: "Example CPU",
		});
		expect(host.class).toBe("8 vCPU, 8 GiB, x86_64, Linux 6.1.190+");
		expect(host.cpuCount).toBe(8);
		expect(host.memoryGiB).toBe(8);
		expect(host.cpu).toBe("Example CPU");
	});

	test("rounds memory to whole GiB and keeps the class free of path and host names", () => {
		const host = hostOf({
			cpuCount: 4,
			memoryBytes: 7.6 * 1024 ** 3,
			arch: "arm64",
			system: "Darwin",
			kernel: "25.0.0",
			cpu: null,
		});
		expect(host.memoryGiB).toBe(8);
		expect(host.class).toBe("4 vCPU, 8 GiB, arm64, Darwin 25.0.0");
		expect(host.class).not.toContain("/");
	});
});
