import { describe, expect, it } from "vitest";
import { defaultCompletionSoundCommand, playCompletionSound } from "./completion-sound.ts";

function harness() {
	const spawned: Array<{ command: string; args: string[]; options: unknown }> = [];
	let bells = 0;
	let unreffed = 0;
	return {
		spawned,
		get bells() {
			return bells;
		},
		get unreffed() {
			return unreffed;
		},
		deps: {
			spawn: (command: string, args: string[], options: unknown) => {
				spawned.push({ command, args, options });
				return {
					unref: () => {
						unreffed += 1;
					},
				};
			},
			writeBell: () => {
				bells += 1;
			},
		},
	};
}

describe("completion sound", () => {
	it("runs the configured command detached when a turn ends", () => {
		const h = harness();
		playCompletionSound({ enabled: true, command: "say mission" }, h.deps);
		expect(h.spawned).toEqual([
			{ command: "/bin/sh", args: ["-c", "say mission"], options: { detached: true, stdio: "ignore" } },
		]);
		expect(h.unreffed).toBe(1);
		expect(h.bells).toBe(0);
	});

	it("rings the bell when no command is configured", () => {
		const h = harness();
		playCompletionSound({ enabled: true, command: "   " }, h.deps);
		expect(h.spawned).toEqual([]);
		expect(h.bells).toBe(1);
	});

	it("stays silent when disabled, and a spawn failure never throws", () => {
		const h = harness();
		playCompletionSound({ enabled: false, command: "say mission" }, h.deps);
		expect(h.spawned).toEqual([]);
		expect(h.bells).toBe(0);

		playCompletionSound(
			{ enabled: true, command: "say mission" },
			{
				spawn: () => {
					throw new Error("no afplay");
				},
				writeBell: () => {},
			},
		);
	});

	it("defaults to a spoken cue on macOS only", () => {
		expect(defaultCompletionSoundCommand("darwin")).toContain("mission complete");
		expect(defaultCompletionSoundCommand("linux")).toBe("");
	});
});
