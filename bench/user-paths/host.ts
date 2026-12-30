import { arch, cpus, release, totalmem, type } from "node:os";

/** What kind of machine a run measured on, without naming it: vCPU count, memory, architecture, kernel, CPU model. */
export interface Host {
	/** For example "8 vCPU, 8 GiB, x86_64, Linux 6.1.190". */
	readonly class: string;
	readonly cpuCount: number;
	readonly memoryGiB: number;
	readonly arch: string;
	readonly kernel: string;
	readonly cpu: string | null;
}

export interface HostFacts {
	readonly cpuCount: number;
	readonly memoryBytes: number;
	readonly arch: string;
	readonly kernel: string;
	readonly system: string;
	readonly cpu: string | null;
}

/** The host class and its facts, derived so two machines of the same size compare under one class. */
export function hostOf(facts: HostFacts): Host {
	const memoryGiB = Math.round(facts.memoryBytes / 1024 ** 3);
	return {
		class: `${facts.cpuCount} vCPU, ${memoryGiB} GiB, ${facts.arch}, ${facts.system} ${facts.kernel}`,
		cpuCount: facts.cpuCount,
		memoryGiB,
		arch: facts.arch,
		kernel: facts.kernel,
		cpu: facts.cpu,
	};
}

export function currentHost(): Host {
	const first = cpus()[0];
	return hostOf({
		cpuCount: cpus().length,
		memoryBytes: totalmem(),
		arch: arch(),
		kernel: release(),
		system: type(),
		cpu: first?.model ?? null,
	});
}
