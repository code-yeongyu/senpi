import { APP_NAME } from "../config.ts";
import { prepareHttpDispatcher } from "../core/undici.lazy.ts";

export async function setupCli(): Promise<void> {
	process.title = APP_NAME;
	process.env.PI_CODING_AGENT = "true";
	process.env.AI_AGENT = "pi";
	process.emitWarning = (() => {}) as typeof process.emitWarning;

	// Configure undici before provider SDKs issue requests. Settings are applied
	// once SettingsManager has loaded global/project configuration.
	await prepareHttpDispatcher();
}
