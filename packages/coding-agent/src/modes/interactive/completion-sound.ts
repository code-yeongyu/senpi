import { spawn } from "node:child_process";

/**
 * What the TUI plays when a turn finishes. `command` runs through the shell, detached, so a
 * slow sound never delays the prompt; an empty command means the terminal bell instead.
 */
export interface CompletionSoundSettings {
	enabled: boolean;
	command: string;
}

export interface CompletionSoundDeps {
	spawn: (command: string, args: string[], options: { detached: boolean; stdio: "ignore" }) => { unref?: () => void };
	writeBell: () => void;
}

export function defaultCompletionSoundCommand(platform: string = process.platform): string {
	return platform === "darwin" ? 'say "mission complete"' : "";
}

export function playCompletionSound(
	settings: CompletionSoundSettings,
	deps: CompletionSoundDeps,
): void {
	if (!settings.enabled) return;
	const command = settings.command.trim();
	if (command === "") {
		deps.writeBell();
		return;
	}
	try {
		const child = deps.spawn("/bin/sh", ["-c", command], { detached: true, stdio: "ignore" });
		child.unref?.();
	} catch {
		// A missing sound tool must never break the turn that just finished.
	}
}

export const defaultCompletionSoundDeps: CompletionSoundDeps = {
	spawn,
	writeBell: () => process.stdout.write("\x07"),
};
