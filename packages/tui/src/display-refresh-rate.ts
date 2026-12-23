import { getNativePlatformHelper } from "./native-platform.ts";
import { isSshSession } from "./ssh-session.ts";

/** Refresh rate in Hz of the fastest local display; `undefined` when it is unknown or the terminal is remote. */
export async function displayRefreshRate(): Promise<number | undefined> {
	if (isSshSession()) return undefined;
	return (await getNativePlatformHelper()?.getDisplayRefreshRate?.()) || undefined;
}
