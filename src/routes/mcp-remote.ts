// Remote MCP endpoint (Streamable HTTP)
//
// Exposes the same 13 Scire tools as the local stdio server,
// but over HTTPS, so Scire can be added as a custom
// connector in claude.ai (web, desktop, mobile) or in
// Claude Code — no local Node process required.
//
//   POST /mcp/<mcp-key>              ← claude.ai custom connector URL
//   POST /mcp  + Authorization: Bearer <mcp-key>
//                                    ← clients that can send headers
//
// claude.ai custom connectors can't send custom headers, so
// the key may ride in the URL path. Treat that URL like a
// password; revoke the key in Settings → MCP API Keys to cut
// off access instantly.
//
// Stateless: each request builds a fresh McpServer +
// transport. Tool calls are dispatched in-process to the
// existing read-only /api/mcp/* routes with the caller's
// key, so auth, read-only enforcement and audit logging are
// unchanged.

import type { Context, Hono } from "hono";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Env } from "../types.js";
import { hashKey } from "./mcp.js";
import { externalUrl } from "../services/url.js";
import { createScireServer } from "../mcp/tools.js";

export function isRemoteMcpPath(path: string): boolean {
  return path === "/mcp" || path.startsWith("/mcp/");
}

function extractKey(c: Context<{ Bindings: Env }>): string | null {
  const fromPath = c.req.param("key");
  if (fromPath) return fromPath;
  const auth = c.req.header("Authorization");
  if (auth && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim() || null;
  }
  return null;
}

async function keyIsValid(
  c: Context<{ Bindings: Env }>,
  key: string
): Promise<boolean> {
  const row = await c.env.DB
    .prepare("SELECT id FROM mcp_api_keys WHERE key_hash = ?")
    .bind(hashKey(key))
    .first<{ id: string }>();
  return !!row;
}

export function mountRemoteMcp(app: Hono<{ Bindings: Env }>): void {
  const handler = async (c: Context<{ Bindings: Env }>) => {
    const key = extractKey(c);
    if (!key || !(await keyIsValid(c, key))) {
      return c.json(
        {
          jsonrpc: "2.0",
          error: { code: -32001, message: "Invalid or missing MCP key" },
          id: null,
        },
        401
      );
    }

    const publicUrl = externalUrl(c, "");
    const fwdProto = new URL(publicUrl).protocol.replace(":", "");
    const fwdHost = new URL(publicUrl).host;

    // In-process call into /api/mcp/* — no network hop.
    const fetcher = (path: string) =>
      Promise.resolve(
        app.request(
          `/api/mcp${path}`,
          {
            headers: {
              "X-MCP-Key": key,
              "X-Forwarded-Proto": fwdProto,
              "X-Forwarded-Host": fwdHost,
            },
          },
          c.env
        )
      );

    const server = createScireServer(fetcher, publicUrl);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined, // stateless
      enableJsonResponse: true,
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      // Response is fully buffered (enableJsonResponse), so
      // it's safe to tear down after handleRequest resolves.
      void server.close();
    }
  };

  app.all("/mcp", handler);
  app.all("/mcp/:key", handler);
}
