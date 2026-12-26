import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
	CallToolRequestSchema,
	isInitializeRequest,
	ListToolsRequestSchema,
	PingRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

export interface LazyFixtureTool {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema: Record<string, unknown>;
}

export interface LazyMcpRequest {
	readonly method: string;
	readonly params?: Record<string, unknown>;
}

export interface LazyInitializeParams {
	readonly clientInfo?: { readonly name?: string; readonly title?: string; readonly version?: string };
	readonly capabilities?: Record<string, unknown>;
	readonly protocolVersion?: string;
	readonly [key: string]: unknown;
}

export interface LazyHttpMcpServer {
	readonly url: string;
	readonly requests: readonly LazyMcpRequest[];
	readonly initializeParams: readonly LazyInitializeParams[];
	readonly calls: readonly { readonly name: string; readonly arguments: Record<string, unknown> }[];
	httpRequestCount(): number;
	count(method: string): number;
	setTools(tools: readonly LazyFixtureTool[]): void;
	/** While true, tools/list is answered with HTTP 500; every other request works. */
	failToolsList(fail: boolean): void;
	waitForMethod(method: string, count?: number): Promise<void>;
	notifyToolsChanged(): Promise<void>;
	holdInitialize(): void;
	releaseInitialize(): void;
	close(): Promise<void>;
}

interface FixtureSession {
	readonly server: Server;
	readonly transport: StreamableHTTPServerTransport;
}

/** A local Streamable HTTP MCP server that counts connections (initialize) and requests, and can hold initialize. */
export async function startLazyHttpMcpServer(initialTools: readonly LazyFixtureTool[]): Promise<LazyHttpMcpServer> {
	let tools = [...initialTools];
	const requests: LazyMcpRequest[] = [];
	const initializeParams: LazyInitializeParams[] = [];
	const calls: { name: string; arguments: Record<string, unknown> }[] = [];
	const waiters: { method: string; count: number; resolve: () => void }[] = [];
	const sessions = new Map<string, FixtureSession>();
	let toolsListFails = false;
	let httpRequests = 0;
	let initializeGate: Promise<void> | undefined;
	let releaseGate: (() => void) | undefined;

	const notify = (method: string): void => {
		const total = requests.filter((request) => request.method === method).length;
		for (let index = waiters.length - 1; index >= 0; index -= 1) {
			const waiter = waiters[index];
			if (waiter !== undefined && waiter.method === method && total >= waiter.count) {
				waiters.splice(index, 1);
				waiter.resolve();
			}
		}
	};

	const createSessionServer = (): Server => {
		const server = new Server(
			{ name: "lazy-http-fixture", version: "1.0.0" },
			{ capabilities: { tools: { listChanged: true } } },
		);
		server.setRequestHandler(PingRequestSchema, () => ({}));
		server.setRequestHandler(ListToolsRequestSchema, () => ({
			tools: tools.map((tool) => ({
				name: tool.name,
				...(tool.description === undefined ? {} : { description: tool.description }),
				inputSchema: tool.inputSchema,
			})),
		}));
		server.setRequestHandler(CallToolRequestSchema, (request) => {
			const args = (request.params.arguments ?? {}) as Record<string, unknown>;
			calls.push({ name: request.params.name, arguments: args });
			if (!tools.some((tool) => tool.name === request.params.name)) {
				return {
					isError: true,
					content: [{ type: "text", text: "unknown lazy fixture tool " + request.params.name }],
				};
			}
			return { content: [{ type: "text", text: "lazy " + request.params.name + " " + JSON.stringify(args) }] };
		});
		return server;
	};

	const record = (body: unknown): void => {
		if (typeof body !== "object" || body === null || Array.isArray(body)) return;
		const message = body as { method?: unknown; id?: unknown; params?: Record<string, unknown> };
		if (typeof message.method !== "string" || message.id === undefined) return;
		requests.push({
			method: message.method,
			...(message.params === undefined ? {} : { params: message.params }),
		});
		if (message.method === "initialize") initializeParams.push((message.params ?? {}) as LazyInitializeParams);
		notify(message.method);
	};

	const httpServer = createServer(async (req, res) => {
		httpRequests += 1;
		try {
			if (req.method !== "POST") {
				writeJson(res, 405, { error: "lazy fixture only supports POST /mcp" });
				return;
			}
			if (req.url !== "/mcp") {
				writeJson(res, 404, { error: "unknown lazy fixture route" });
				return;
			}
			const body = await readJsonBody(req);
			const header = req.headers["mcp-session-id"];
			const sessionId = Array.isArray(header) ? header[0] : header;
			if (sessionId !== undefined) {
				const session = sessions.get(sessionId);
				if (session === undefined) {
					writeJson(res, 404, { error: "lazy fixture session expired" });
					return;
				}
				record(body);
				if (toolsListFails && (body as { method?: unknown }).method === "tools/list") {
					writeJson(res, 500, { error: "lazy fixture cannot list its tools" });
					return;
				}
				await session.transport.handleRequest(req, res, body);
				return;
			}
			if (!isInitializeRequest(body)) {
				writeJson(res, 404, { error: "lazy fixture session required" });
				return;
			}
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => "lazy-" + randomUUID() });
			const server = createSessionServer();
			await server.connect(transport);
			record(body);
			if (initializeGate !== undefined) await initializeGate;
			await transport.handleRequest(req, res, body);
			if (transport.sessionId !== undefined) sessions.set(transport.sessionId, { server, transport });
		} catch (error) {
			if (!res.headersSent) {
				writeJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
			}
		}
	});
	await new Promise<void>((resolve, reject) => {
		httpServer.once("error", reject);
		httpServer.listen(0, "127.0.0.1", resolve);
	});
	const address = httpServer.address();
	if (address === null || typeof address === "string") throw new Error("lazy HTTP fixture did not bind to TCP");
	return {
		url: "http://127.0.0.1:" + address.port + "/mcp",
		requests,
		initializeParams,
		calls,
		httpRequestCount: () => httpRequests,
		count: (method) => requests.filter((request) => request.method === method).length,
		setTools: (next) => {
			tools = [...next];
		},
		failToolsList: (fail) => {
			toolsListFails = fail;
		},
		waitForMethod: (method, count = 1) => {
			if (requests.filter((request) => request.method === method).length >= count) return Promise.resolve();
			return new Promise<void>((resolve) => {
				waiters.push({ method, count, resolve });
			});
		},
		notifyToolsChanged: async () => {
			for (const { server } of sessions.values()) await server.sendToolListChanged();
		},
		holdInitialize: () => {
			initializeGate = new Promise<void>((resolve) => {
				releaseGate = resolve;
			});
		},
		releaseInitialize: () => {
			const release = releaseGate;
			releaseGate = undefined;
			initializeGate = undefined;
			release?.();
		},
		close: async () => {
			const release = releaseGate;
			releaseGate = undefined;
			initializeGate = undefined;
			release?.();
			for (const { server, transport } of sessions.values()) {
				await transport.close().catch(() => undefined);
				await server.close().catch(() => undefined);
			}
			sessions.clear();
			await new Promise<void>((resolve) => {
				httpServer.close(() => resolve());
				httpServer.closeAllConnections?.();
			});
		},
	};
}

function readJsonBody(req: IncomingMessage): Promise<unknown> {
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		req.on("data", (chunk: Buffer) => chunks.push(chunk));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			try {
				resolve(raw ? JSON.parse(raw) : undefined);
			} catch (error) {
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
		req.on("error", reject);
	});
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}
