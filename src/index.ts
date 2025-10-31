import { LunchMoneyClient } from "./client";
import { createManifest, Manifest, ToolDefinition } from "./tools";

export interface Env {
  LUNCHMONEY_TOKEN: string;
  LUNCHMONEY_API_BASE?: string;
  MCP_ACCESS_TOKEN?: string;
}

const JSON_RPC_VERSION = "2.0";
const DEFAULT_PROTOCOL_VERSION = "2024-05-01";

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
    if (request.headers.get("Upgrade") === "websocket") {
      if (!env.LUNCHMONEY_TOKEN) {
        return new Response("Missing LUNCHMONEY_TOKEN secret", { status: 500 });
      }

      const client = new LunchMoneyClient({
        token: env.LUNCHMONEY_TOKEN,
        baseUrl: env.LUNCHMONEY_API_BASE ?? "https://dev.lunchmoney.app/v1"
      });
      const manifest = createManifest(client);

      const pair = new WebSocketPair();
      const [clientSocket, serverSocket] = Object.values(pair);
      const connection = new McpConnection(serverSocket, manifest);
      connection.start();

      return new Response(null, { status: 101, webSocket: clientSocket });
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

class McpConnection {
  private readonly socket: WebSocket;
  private readonly manifest: Manifest;
  private readonly tools: Map<string, ToolDefinition>;
  private readonly pending: Set<Promise<unknown>> = new Set();

  constructor(socket: WebSocket, manifest: Manifest) {
    this.socket = socket;
    this.manifest = manifest;
    this.tools = new Map(manifest.tools.map((tool) => [tool.name, tool]));
  }

  start(): void {
    this.socket.accept();

    this.socket.addEventListener("message", (event) => {
      const promise = this.handleMessage(event.data);
      this.pending.add(promise);
      promise.finally(() => this.pending.delete(promise)).catch((error) => {
        console.error("Error handling MCP message", error);
      });
    });

    this.socket.addEventListener("close", () => {
      for (const pending of this.pending) {
        pending.catch(() => undefined);
      }
      this.pending.clear();
    });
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
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify(message));
    }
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
