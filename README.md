# Lunch Money MCP on Cloudflare Workers

This project hosts a remote [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server on Cloudflare Workers that exposes read-only tools backed by the [Lunch Money](https://lunchmoney.dev) REST API. The Worker upgrades incoming MCP WebSocket connections and proxies tool invocations to the Lunch Money API using a personal access token.

## Features

- Read-only coverage of key Lunch Money resources: assets, categories, budgets, tags, recurring expenses, and transactions.
- Minimal JSON-RPC implementation tailored to the MCP handshake, tool discovery, and tool invocation lifecycle.
- Supports both WebSocket and Server-Sent Events (SSE) transports so you can connect from browsers, Cloudflare AI Gateway, or other HTTP-only environments.
- Optional bearer token auth layer that protects the Worker from unauthorized MCP connections.
- Schema descriptions for each tool to help MCP clients validate arguments before invocation.

## Project structure

```
src/
  client.ts       // Small Lunch Money API helper client
  index.ts        // Cloudflare Worker entry point + MCP JSON-RPC server
  tools.ts        // Tool manifest definitions and argument normalization
wrangler.toml     // Cloudflare Worker configuration
```

## Prerequisites

- Node.js 18+
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/)
- A Lunch Money personal access token with read-only permissions

> **Note:** The development container used to author this project cannot install npm dependencies due to network restrictions. When you clone the repository locally, run `npm install` to fetch the packages declared in `package.json`.

## Local development

1. Install dependencies:
   ```bash
   npm install
   ```
2. Authenticate Wrangler with your Cloudflare account:
   ```bash
   npx wrangler login
   ```
3. Store the Lunch Money token as a secret:
   ```bash
   npx wrangler secret put LUNCHMONEY_TOKEN
   ```
4. (Recommended) Add a bearer token that clients must supply via the `Authorization` header when connecting to the MCP server:
   ```bash
   npx wrangler secret put MCP_ACCESS_TOKEN
   ```
5. Start a local development server that supports MCP WebSocket or SSE connections:
   ```bash
   npm run dev
   ```

The Worker responds to standard HTTP requests with a simple health message. MCP clients can either perform a WebSocket upgrade request or establish an SSE session to speak MCP with the Worker.

### Connecting over SSE

Some HTTP environments (for example, Cloudflare AI Gateway) only support Server-Sent Events. To initiate an SSE-backed MCP session:

1. Initiate the SSE stream and capture the session identifier returned in the `X-MCP-Session` response header:
   ```bash
   curl -N \
     -H "Accept: text/event-stream" \
     -H "Authorization: Bearer $MCP_ACCESS_TOKEN" \
     http://127.0.0.1:8787/ > stream.log
   ```
   Keep this connection running; the Worker will stream JSON-RPC responses over the SSE channel.
2. Use the reported session identifier to send MCP JSON-RPC requests via POST:
   ```bash
   curl \
     -H "Content-Type: application/json" \
     -H "Authorization: Bearer $MCP_ACCESS_TOKEN" \
     -H "X-MCP-Session: <session-id>" \
     -d '{"jsonrpc":"2.0","id":"1","method":"initialize"}' \
     http://127.0.0.1:8787/
   ```
   The Worker validates the JSON payload and pushes the response to the SSE stream. Subsequent MCP method calls (e.g., `tools/list`, `tools/call`) follow the same pattern.

When you are done, close the SSE stream (Ctrl+C). The Worker cleans up the in-memory session state automatically.

### Testing with MCP Inspector

Use the [MCP Inspector](https://www.npmjs.com/package/@modelcontextprotocol/inspector) to manually exercise the Worker tools over WebSockets:

1. Start the Worker locally (optionally choosing a port that the inspector can reach):
   ```bash
   npm run dev -- --port 8787
   ```
2. In another terminal, launch the inspector and connect it to the development Worker (passing the same bearer token you configured as the `Authorization` header):
   ```bash
   npx @modelcontextprotocol/inspector@latest http://127.0.0.1:8787 --header "Authorization: Bearer $MCP_ACCESS_TOKEN"
   ```
   The inspector also ships a `mcp-inspector` binary when installed globally (`npm install -g @modelcontextprotocol/inspector`). You can invoke it similarly: `mcp-inspector http://127.0.0.1:8787 --header "Authorization: Bearer $MCP_ACCESS_TOKEN"`.
3. After the handshake completes you should see the Lunch Money tools listed. Select a tool, provide any required parameters, and execute it to inspect the JSON response payload.

## Deployment

Publish to Cloudflare Workers with:

```bash
npm run deploy
```

Ensure the `LUNCHMONEY_TOKEN` secret is configured in the target environment before deploying.

If you secured the Worker locally with `MCP_ACCESS_TOKEN`, add the same secret in your production environment so remote MCP clients must authenticate.

## Authentication

The Worker checks for the optional `MCP_ACCESS_TOKEN` secret on every request. When set, clients must provide an `Authorization: Bearer <token>` header to receive either the WebSocket upgrade or the health response. Omit the secret to allow unauthenticated access (not recommended for production).


## Extending the toolset

- **Additional read-only endpoints:** Add helper methods in `src/client.ts`, create new tool definitions in `src/tools.ts`, and include them in the manifest.
- **Caching:** For frequently requested resources (e.g., categories), wrap the client methods with caching logic using Workers KV or in-memory caches.
- **Error handling:** The JSON-RPC server currently forwards Lunch Money API errors as MCP tool errors. Extend this logic to surface more granular error codes or retry semantics if needed.

## References

- Cloudflare Remote MCP Server guide: <https://developers.cloudflare.com/agents/guides/remote-mcp-server/>
- Lunch Money API reference: <https://lunchmoney.dev/#lunch-money-developers>
