import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import {
	setBedrockProviderModule,
	setCursorAgentProviderModule,
	setDevinAgentProviderModule,
} from "@earendil-works/pi-ai/compat";

let registered = false;

/**
 * Register bundled Node-only providers and OAuth flows once in each Bun isolate. The providers are loaders: their
 * graphs (the AWS SDK, the protobuf transports) load with the first request to that provider, not on every start.
 */
export function registerBunRuntimeModules(): void {
	if (registered) return;
	setBedrockProviderModule(async () => (await import("@earendil-works/pi-ai/bedrock-provider")).bedrockProviderModule);
	setCursorAgentProviderModule(
		async () => (await import("@earendil-works/pi-ai/cursor-agent-provider")).cursorAgentProviderModule,
	);
	setDevinAgentProviderModule(async () => (await import("@earendil-works/pi-ai/devin-provider")).devinProviderModule);
	registerBunOAuthFlows();
	registered = true;
}
