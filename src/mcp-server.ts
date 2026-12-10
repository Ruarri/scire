#!/usr/bin/env node
//
// Scire MCP Server — local stdio transport
//
// A thin bridge between Claude Desktop and the Scire API.
// Tool definitions live in src/mcp/tools.ts and are shared
// with the remote Streamable HTTP endpoint (/mcp/:key).
//
// Configuration (env vars):
//   SCIRE_API_URL  — e.g. https://your-app.onrender.com
//   SCIRE_MCP_KEY  — API key from Settings → MCP API Keys
//
// Usage with Claude Desktop — add to
// ~/Library/Application Support/Claude/claude_desktop_config.json:
//
//   {
//     "mcpServers": {
//       "scire": {
//         "command": "npx",
//         "args": ["tsx", "/path/to/scire/src/mcp-server.ts"],
//         "env": {
//           "SCIRE_API_URL": "https://your-app.onrender.com",
//           "SCIRE_MCP_KEY": "mcp_..."
//         }
//       }
//     }
//   }
//
// Prefer the remote connector instead? See "Remote MCP
// connector" in the README — no local process needed.

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createScireServer } from "./mcp/tools.js";

const envUrl = process.env.SCIRE_API_URL;
const envKey = process.env.SCIRE_MCP_KEY;

if (!envUrl || !envKey) {
  console.error(
    "SCIRE_API_URL and SCIRE_MCP_KEY are required.\n" +
    "Set them in your Claude Desktop MCP server config."
  );
  process.exit(1);
}

const apiUrl: string = envUrl.replace(/\/+$/, "");
const apiKey: string = envKey;

const server = createScireServer(
  (path) =>
    fetch(`${apiUrl}/api/mcp${path}`, {
      headers: { "X-MCP-Key": apiKey },
    }),
  apiUrl
);

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("MCP server fatal error:", err);
  process.exit(1);
});
