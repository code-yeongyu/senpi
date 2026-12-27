import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import todotoolsExtension from "../../../src/core/extensions/builtin/todotools/index.ts";
import { createHarness, type Harness } from "../harness.ts";

export interface RecordedRequest {
	readonly model: string;
	readonly toolChoice: unknown;
}

export type GatewayScript = (request: RecordedRequest, index: number, response: ServerResponse) => void;

export const PRIMARY_ID = "antigravity-acp/gemini-helium";
export const SECONDARY_ID = "fallback/claude-backup";
export const PROVIDER = "opencodex";
export const BACKUP_PROVIDER = "backup-gateway";
export const FORCED_TODO = { type: "function", function: { name: "todo" } };

export const UPSTREAM_ERROR_EVENT = JSON.stringify({
	error: {
		message: "The provider failed to complete the request.",
		type: "server_error",
		param: null,
		code: "upstream_server_error",
	},
});

export function sseErrorEvent(type: string, message: string, code: string | null = null): string {
	return JSON.stringify({ error: { message, type, param: null, code } });
}

export function writeSse(response: ServerResponse, payloads: readonly string[]): void {
	response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	for (const payload of payloads) {
		response.write(`data: ${payload}\n\n`);
	}
	response.end();
}

export function textChunk(text: string, finishReason: string | null = null): string {
	return JSON.stringify({
		id: "chatcmpl-9386",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: text ? { content: text } : {}, finish_reason: finishReason }],
	});
}

export function toolCallChunk(name: string, args: string): string {
	return JSON.stringify({
		id: "chatcmpl-9386-tool",
		object: "chat.completion.chunk",
		choices: [
			{
				index: 0,
				delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name, arguments: args } }] },
				finish_reason: null,
			},
		],
	});
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
	const chunks: Buffer[] = [];
	for await (const chunk of request) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
	}
	const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
	return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

export async function startGateway(script: GatewayScript): Promise<{
	readonly baseUrl: string;
	readonly requests: RecordedRequest[];
	readonly close: () => Promise<void>;
}> {
	const requests: RecordedRequest[] = [];
	const server: Server = createServer((req, res) => {
		void readJsonBody(req).then((body) => {
			const record: RecordedRequest = {
				model: typeof body.model === "string" ? body.model : "",
				toolChoice: body.tool_choice,
			};
			const index = requests.length;
			requests.push(record);
			script(record, index, res);
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as AddressInfo;
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		requests,
		close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
	};
}

export function primaryTarget(baseUrl: string) {
	return { api: "openai-completions" as const, provider: PROVIDER, baseUrl, id: PRIMARY_ID };
}

function gatewayModel(id: string, name: string, baseUrl: string) {
	return {
		id,
		name,
		api: "openai-completions" as const,
		reasoning: false,
		input: ["text"] as ("text" | "image")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8192,
		baseUrl,
	};
}

export async function createGatewaySession(
	harnesses: Harness[],
	baseUrl: string,
	options: {
		readonly withFallback: boolean;
		readonly firstTurnPlan?: "force" | "remind" | "off";
		readonly maxRetries?: number;
	},
): Promise<Harness> {
	const harness = await createHarness({
		extensionFactories: [todotoolsExtension],
		fileSettings: true,
		settings: {
			todo: { firstTurnPlan: options.firstTurnPlan ?? "force" },
			retry: {
				enabled: true,
				maxRetries: options.maxRetries ?? 2,
				baseDelayMs: 1,
				...(options.withFallback
					? { fallbackChains: { [`${PROVIDER}/${PRIMARY_ID}`]: [`${BACKUP_PROVIDER}/${SECONDARY_ID}`] } }
					: {}),
			},
		},
	});
	harnesses.push(harness);
	harness.getExtensionRunner().setUIContext(undefined, "rpc");
	harness.modelRegistry.registerProvider(PROVIDER, {
		baseUrl,
		apiKey: "test-gateway-key",
		api: "openai-completions",
		models: [gatewayModel(PRIMARY_ID, "Gemini Helium", baseUrl)],
	});
	harness.modelRegistry.registerProvider(BACKUP_PROVIDER, {
		baseUrl,
		apiKey: "test-backup-key",
		api: "openai-completions",
		models: [gatewayModel(SECONDARY_ID, "Backup Model", baseUrl)],
	});
	const primaryModel = harness.modelRegistry.find(PROVIDER, PRIMARY_ID);
	if (!primaryModel) throw new Error("Primary gateway model not found");
	await harness.session.setModel(primaryModel);
	return harness;
}
