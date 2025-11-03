import { LunchMoneyClient } from "./client";
import { createManifest, Manifest, ToolDefinition } from "./tools";

export interface Env {
  LUNCHMONEY_TOKEN: string;
  LUNCHMONEY_API_BASE?: string;
  MCP_ACCESS_TOKEN?: string;
}

const JSON_RPC_VERSION = "2.0";
const DEFAULT_PROTOCOL_VERSION = "2024-05-01";
const SSE_SESSION_HEADER = "X-MCP-Session";
const SOCKET_READY_STATE_OPEN = 1;

const sseSessions = new Map<string, SseSessionRecord>();

function authorizeRequest(request: Request, expectedToken?: string): Response | null {
  if (!expectedToken) {
    return null;
  }

  const header = request.headers.get("Authorization");
  if (!header) {
    return unauthorizedResponse();
  }

  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) {
    return unauthorizedResponse();
  }

  const token = match[1].trim();
  if (token !== expectedToken) {
    return unauthorizedResponse();
  }

  return null;
}

function unauthorizedResponse(): Response {
  return new Response("Unauthorized", {
    status: 401,
    headers: {
      "WWW-Authenticate": 'Bearer realm="Lunch Money MCP"'
    }
  });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const authFailure = authorizeRequest(request, env.MCP_ACCESS_TOKEN);
    if (authFailure) {
      return authFailure;
    }
    if (request.method === "POST" && request.headers.has(SSE_SESSION_HEADER)) {
      return handleSseMessage(request);
    }

    if (isSseRequest(request)) {
      return handleSseHandshake(request, env);
    }

    if (request.headers.get("Upgrade") === "websocket") {
      return handleWebSocketUpgrade(env);
    }

    if (request.method === "GET") {
      return new Response("Lunch Money MCP Worker", {
        status: 200,
        headers: { "content-type": "text/plain" }
      });
    }

    return new Response("Not found", { status: 404 });
  }
};

function handleWebSocketUpgrade(env: Env): Response {
  if (!env.LUNCHMONEY_TOKEN) {
    return new Response("Missing LUNCHMONEY_TOKEN secret", { status: 500 });
  }

  const { manifest } = createLunchMoneyManifest(env);

  const pair = new WebSocketPair();
  const [clientSocket, serverSocket] = Object.values(pair) as [WebSocket, WebSocket];
  const connection = new McpConnection(serverSocket as unknown as SocketLike, manifest);
  connection.start();

  return new Response(null, { status: 101, webSocket: clientSocket });
}

function handleSseHandshake(_request: Request, env: Env): Response {
  if (!env.LUNCHMONEY_TOKEN) {
    return new Response("Missing LUNCHMONEY_TOKEN secret", { status: 500 });
  }

  const { manifest } = createLunchMoneyManifest(env);
  const { socket, stream, dispose } = createSseChannel();
  const connection = new McpConnection(socket, manifest);
  const sessionId = crypto.randomUUID();

  connection.start();
  socket.sendComment(`session ${sessionId} ready`);

  socket.addEventListener("close", () => {
    sseSessions.delete(sessionId);
    dispose();
  });

  sseSessions.set(sessionId, { connection, socket });

  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      [SSE_SESSION_HEADER]: sessionId
    }
  });
}

async function handleSseMessage(request: Request): Promise<Response> {
  const sessionId = request.headers.get(SSE_SESSION_HEADER);
  if (!sessionId) {
    return new Response(`Missing ${SSE_SESSION_HEADER} header`, { status: 400 });
  }

  const session = sseSessions.get(sessionId);
  if (!session) {
    return new Response("Unknown MCP session", { status: 404 });
  }

  let payloadText: string;
  try {
    const text = await request.text();
    payloadText = text.trim().length === 0 ? "{}" : text;
    JSON.parse(payloadText);
  } catch (error) {
    console.error("Invalid SSE MCP payload", error);
    return new Response("Invalid JSON payload", { status: 400 });
  }

  try {
    await session.connection.receive(payloadText);
  } catch (error) {
    console.error("Failed to process MCP message", error);
    return new Response("Failed to process MCP message", { status: 500 });
  }

  return new Response(null, { status: 202 });
}

function createLunchMoneyManifest(env: Env): { manifest: Manifest } {
  const client = new LunchMoneyClient({
    token: env.LUNCHMONEY_TOKEN,
    baseUrl: env.LUNCHMONEY_API_BASE ?? "https://dev.lunchmoney.app/v1"
  });
  const manifest = createManifest(client);
  return { manifest };
}

function createSseChannel(): {
  socket: SseSocket;
  stream: ReadableStream<Uint8Array>;
  dispose: () => void;
} {
  const encoder = new TextEncoder();
  let socketRef: SseSocket | undefined;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      socketRef = new SseSocketImpl(controller, encoder);
      socketRef.accept();
      socketRef.startKeepAlive();
      controller.enqueue(encoder.encode(`: connected ${new Date().toISOString()}\n\n`));
    },
    cancel() {
      socketRef?.handleDisconnect();
    }
  });

  if (!socketRef) {
    throw new Error("Failed to initialize SSE socket");
  }

  const dispose = () => {
    socketRef?.stopKeepAlive();
  };

  return { socket: socketRef, stream, dispose };
}

function isSseRequest(request: Request): boolean {
  const upgrade = request.headers.get("Upgrade");
  if (upgrade && upgrade.toLowerCase() === "websocket") {
    return false;
  }

  const accept = request.headers.get("Accept") ?? "";
  if (accept.toLowerCase().includes("text/event-stream")) {
    return true;
  }

  const transportHeader = request.headers.get("cf-mcp-transport");
  if (transportHeader && transportHeader.toLowerCase() === "sse") {
    return true;
  }

  const url = new URL(request.url);
  return url.searchParams.get("transport") === "sse";
}

interface SseSessionRecord {
  connection: McpConnection;
  socket: SseSocket;
}

interface SocketLike {
  accept(): void;
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(
    type: "message" | "close",
    listener: (event: MessageEventLike | CloseEventLike) => void
  ): void;
}

interface SseSocket extends SocketLike {
  sendComment(comment: string): void;
  startKeepAlive(): void;
  stopKeepAlive(): void;
  handleDisconnect(): void;
}

interface MessageEventLike {
  data: unknown;
}

interface CloseEventLike {
  code?: number;
  reason?: string;
}

class SseSocketImpl implements SseSocket {
  readyState = 0;
  private keepAliveTimer: number | undefined;
  private readonly messageListeners = new Set<(event: MessageEventLike) => void>();
  private readonly closeListeners = new Set<(event: CloseEventLike) => void>();

  constructor(
    private readonly controller: ReadableStreamDefaultController<Uint8Array>,
    private readonly encoder: TextEncoder
  ) {}

  accept(): void {
    if (this.readyState === 0) {
      this.readyState = SOCKET_READY_STATE_OPEN;
    }
  }

  send(data: string): void {
    if (this.readyState !== SOCKET_READY_STATE_OPEN) {
      return;
    }
    this.controller.enqueue(this.encoder.encode(`data: ${data}\n\n`));
  }

  sendComment(comment: string): void {
    if (this.readyState !== SOCKET_READY_STATE_OPEN) {
      return;
    }
    this.controller.enqueue(this.encoder.encode(`: ${comment}\n\n`));
  }

  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) {
      return;
    }

    this.readyState = 2;
    this.stopKeepAlive();
    if (reason) {
      this.controller.enqueue(
        this.encoder.encode(`event: close\ndata: ${JSON.stringify({ code, reason })}\n\n`)
      );
    }
    this.controller.close();
    this.readyState = 3;
    this.emitClose({ code, reason });
  }

  handleDisconnect(): void {
    if (this.readyState === 3) {
      return;
    }
    this.stopKeepAlive();
    this.readyState = 3;
    this.emitClose({ code: 1000, reason: "client disconnected" });
  }

  startKeepAlive(): void {
    this.stopKeepAlive();
    this.keepAliveTimer = setInterval(() => {
      this.sendComment(`heartbeat ${new Date().toISOString()}`);
    }, 30_000) as unknown as number;
  }

  stopKeepAlive(): void {
    if (this.keepAliveTimer !== undefined) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = undefined;
    }
  }

  addEventListener(
    type: "message" | "close",
    listener: (event: MessageEventLike | CloseEventLike) => void
  ): void {
    if (type === "message") {
      this.messageListeners.add(listener as (event: MessageEventLike) => void);
    } else if (type === "close") {
      this.closeListeners.add(listener as (event: CloseEventLike) => void);
    }
  }

  private emitClose(event: CloseEventLike): void {
    for (const listener of this.closeListeners) {
      listener(event);
    }
  }
}

class McpConnection {
  private readonly socket: SocketLike;
  private readonly manifest: Manifest;
  private readonly tools: Map<string, ToolDefinition>;
  private readonly pending: Set<Promise<unknown>> = new Set();

  constructor(socket: SocketLike, manifest: Manifest) {
    this.socket = socket;
    this.manifest = manifest;
    this.tools = new Map(manifest.tools.map((tool) => [tool.name, tool]));
  }

  start(): void {
    this.socket.accept();

    this.socket.addEventListener("message", (event) => {
      this.receive(event.data).catch(() => undefined);
    });

    this.socket.addEventListener("close", () => {
      for (const pending of this.pending) {
        pending.catch(() => undefined);
      }
      this.pending.clear();
    });
  }

  receive(data: unknown): Promise<void> {
    const promise = this.handleMessage(data);
    this.pending.add(promise);
    promise
      .finally(() => this.pending.delete(promise))
      .catch((error) => {
        console.error("Error handling MCP message", error);
      });
    return promise;
  }

  private async handleMessage(data: unknown): Promise<void> {
    let message: JsonRpcRequest;
    try {
      if (typeof data !== "string") {
        throw new Error("Unsupported message payload");
      }
      message = JSON.parse(data) as JsonRpcRequest;
    } catch (error) {
      console.error("Failed to parse MCP message", error);
      this.send({
        jsonrpc: JSON_RPC_VERSION,
        id: null,
        error: {
          code: -32700,
          message: "Invalid JSON"
        }
      });
      return;
    }

    if (message.jsonrpc !== JSON_RPC_VERSION) {
      this.send({
        jsonrpc: JSON_RPC_VERSION,
        id: message.id ?? null,
        error: {
          code: -32600,
          message: "Invalid JSON-RPC version"
        }
      });
      return;
    }

    switch (message.method) {
      case "initialize":
        this.handleInitialize(message);
        break;
      case "list_tools":
        this.handleListTools(message);
        break;
      case "tools/list":
        this.handleListTools(message);
        break;
      case "call_tool":
        await this.handleCallTool(message);
        break;
      case "tools/call":
        await this.handleCallTool(message);
        break;
      case "get_manifest":
        this.handleGetManifest(message);
        break;
      case "ping":
        this.send({
          jsonrpc: JSON_RPC_VERSION,
          id: message.id ?? null,
          result: {}
        });
        break;
      case "resources/list":
        this.send({
          jsonrpc: JSON_RPC_VERSION,
          id: message.id ?? null,
          result: {
            resources: []
          }
        });
        break;
      case "prompts/list":
        this.send({
          jsonrpc: JSON_RPC_VERSION,
          id: message.id ?? null,
          result: {
            prompts: []
          }
        });
        break;
      case "shutdown":
        this.send({
          jsonrpc: JSON_RPC_VERSION,
          id: message.id ?? null,
          result: {}
        });
        this.socket.close(1000, "shutdown requested");
        break;
      default:
        this.send({
          jsonrpc: JSON_RPC_VERSION,
          id: message.id ?? null,
          error: {
            code: -32601,
            message: `Unknown method: ${message.method}`
          }
        });
        break;
    }
  }

  private handleInitialize(message: JsonRpcRequest): void {
    const params = (message.params ?? {}) as InitializeParams;
    const protocolVersion =
      typeof params.protocolVersion === "string" && params.protocolVersion.length > 0
        ? params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;

    this.send({
      jsonrpc: JSON_RPC_VERSION,
      id: message.id ?? null,
      result: {
        protocolVersion,
        serverInfo: {
          name: this.manifest.name,
          version: this.manifest.version,
          description: this.manifest.description
        },
        instructions: this.manifest.instructions,
        capabilities: {
          tools: {
            list: true,
            call: true
          }
        }
      }
    });
  }

  private handleListTools(message: JsonRpcRequest): void {
    this.send({
      jsonrpc: JSON_RPC_VERSION,
      id: message.id ?? null,
      result: {
        tools: this.manifest.tools.map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema
        }))
      }
    });
  }

  private handleGetManifest(message: JsonRpcRequest): void {
    this.send({
      jsonrpc: JSON_RPC_VERSION,
      id: message.id ?? null,
      result: {
        manifest: {
          name: this.manifest.name,
          version: this.manifest.version,
          description: this.manifest.description,
          instructions: this.manifest.instructions ?? "",
          tools: this.manifest.tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema
          }))
        }
      }
    });
  }

  private async handleCallTool(message: JsonRpcRequest): Promise<void> {
    const params = (message.params ?? {}) as CallToolParams;
    const toolName = params.name ?? params.toolName;
    const rawArgs = this.normalizeArguments(params.arguments ?? params.args ?? {});

    if (!toolName) {
      this.send({
        jsonrpc: JSON_RPC_VERSION,
        id: message.id ?? null,
        error: {
          code: -32602,
          message: "Tool name missing"
        }
      });
      return;
    }

    const tool = this.tools.get(toolName);
    if (!tool) {
      this.send({
        jsonrpc: JSON_RPC_VERSION,
        id: message.id ?? null,
        error: {
          code: -32601,
          message: `Unknown tool: ${toolName}`
        }
      });
      return;
    }

    let parsedArgs: Record<string, unknown>;
    try {
      parsedArgs = tool.parse(rawArgs);
    } catch (error) {
      this.send({
        jsonrpc: JSON_RPC_VERSION,
        id: message.id ?? null,
        error: {
          code: -32602,
          message:
            error instanceof Error ? `Invalid arguments for ${toolName}: ${error.message}` : `Invalid arguments for ${toolName}`
        }
      });
      return;
    }

    try {
      const result = await tool.execute(parsedArgs);
      const normalizedResult = result === undefined ? null : result;
      this.send({
        jsonrpc: JSON_RPC_VERSION,
        id: message.id ?? null,
        result: {
          content: [
            {
              type: "json",
              json: normalizedResult
            },
            {
              type: "text",
              text: JSON.stringify(normalizedResult, null, 2)
            }
          ]
        }
      });
    } catch (error) {
      console.error(`Tool execution failed for ${toolName}`, error);
      this.send({
        jsonrpc: JSON_RPC_VERSION,
        id: message.id ?? null,
        error: {
          code: -32001,
          message: error instanceof Error ? error.message : "Tool execution failed"
        }
      });
    }
  }

  private send(message: JsonRpcResponse): void {
    if (this.socket.readyState === SOCKET_READY_STATE_OPEN) {
      this.socket.send(JSON.stringify(message));
    }
  }

  private normalizeArguments(raw: unknown): unknown {
    if (raw === null || raw === undefined) {
      return {};
    }

    if (typeof raw === "string") {
      try {
        return JSON.parse(raw);
      } catch {
        return { value: raw };
      }
    }

    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (entry && typeof entry === "object") {
          const typed = entry as { type?: string; json?: unknown; text?: string };
          if (typed.type === "json" && typed.json !== undefined) {
            return typed.json;
          }
          if (typed.type === "application/json") {
            if (typed.json !== undefined) {
              return typed.json;
            }
            if ((typed as { data?: unknown }).data !== undefined) {
              return (typed as { data?: unknown }).data;
            }
          }
          if (typed.type === "text" && typeof typed.text === "string") {
            try {
              return JSON.parse(typed.text);
            } catch {
              return { value: typed.text };
            }
          }
        }
      }
      return {};
    }

    if (typeof raw === "object") {
      return raw;
    }

    return { value: raw };
  }
}

type JsonRpcId = string | number | null;

type JsonRpcRequest = {
  jsonrpc: typeof JSON_RPC_VERSION;
  id?: JsonRpcId;
  method: string;
  params?: unknown;
};

type JsonRpcResponse = {
  jsonrpc: typeof JSON_RPC_VERSION;
  id: JsonRpcId;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
};

interface InitializeParams {
  protocolVersion?: string;
  clientInfo?: {
    name?: string;
    version?: string;
  };
}

interface CallToolParams {
  name?: string;
  toolName?: string;
  arguments?: unknown;
  args?: unknown;
}
