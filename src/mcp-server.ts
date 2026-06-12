#!/usr/bin/env node
//
// Scire MCP Server
//
// A thin bridge between Claude Desktop and the Scire API.
// Translates MCP tool calls into authenticated HTTPS
// requests. No database access, no SQL — all data goes
// through the Scire API.
//
// Configuration (env vars):
//   SCIRE_API_URL  — e.g. https://your-app.onrender.com
//   SCIRE_MCP_KEY  — API key from POST /api/mcp/keys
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

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const envUrl = process.env.SCIRE_API_URL;
const envKey = process.env.SCIRE_MCP_KEY;

if (!envUrl || !envKey) {
  console.error(
    "SCIRE_API_URL and SCIRE_MCP_KEY are required.\n" +
    "Set them in your Claude Desktop MCP server config."
  );
  process.exit(1);
}

const apiUrl: string = envUrl;
const apiKey: string = envKey;

// ── HTTP helper ──────────────────────────────────────

async function api<T>(path: string): Promise<T> {
  const url = `${apiUrl}/api/mcp${path}`;
  const res = await fetch(url, {
    headers: { "X-MCP-Key": apiKey },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(
      `Scire API error ${res.status}: ${body}`
    );
  }
  return res.json() as Promise<T>;
}

function jsonResult(data: unknown) {
  return {
    content: [{
      type: "text" as const,
      text: JSON.stringify(data, null, 2),
    }],
  };
}

// ── MCP Server ───────────────────────────────────────

const server = new McpServer({
  name: "scire",
  version: "1.0.0",
});

// ── Tools ────────────────────────────────────────────

server.registerTool("list_cases", {
  description:
    "List all legal cases in Scire with document " +
    "counts and status",
}, async () => {
  return jsonResult(await api("/cases"));
});

server.registerTool("get_case", {
  description:
    "Get detailed information about a specific case " +
    "including document statistics",
  inputSchema: {
    caseId: z.string().describe("The case ID"),
  },
}, async ({ caseId }) => {
  return jsonResult(await api(`/cases/${caseId}`));
});

server.registerTool("get_case_overview", {
  description:
    "Get the narrative overview/summary of a case — " +
    "a comprehensive written summary of all documents " +
    "and events",
  inputSchema: {
    caseId: z.string().describe("The case ID"),
  },
}, async ({ caseId }) => {
  return jsonResult(
    await api(`/cases/${caseId}/overview`)
  );
});

server.registerTool("get_case_timeline", {
  description:
    "Get the merged timeline of events for a case, " +
    "sorted chronologically. Each event includes " +
    "date, description, individuals involved, and " +
    "Bates references.",
  inputSchema: {
    caseId: z.string().describe("The case ID"),
  },
}, async ({ caseId }) => {
  return jsonResult(
    await api(`/cases/${caseId}/timeline`)
  );
});

server.registerTool("get_individuals", {
  description:
    "Get all individuals mentioned across case " +
    "documents with their mention counts and " +
    "associated events. Includes deduplication " +
    "groups that identify name variants for the " +
    "same person.",
  inputSchema: {
    caseId: z.string().describe("The case ID"),
  },
}, async ({ caseId }) => {
  return jsonResult(
    await api(`/cases/${caseId}/individuals`)
  );
});

server.registerTool("get_bates_index", {
  description:
    "Get the full Bates number index for a case — " +
    "shows which Bates ranges belong to which " +
    "documents",
  inputSchema: {
    caseId: z.string().describe("The case ID"),
  },
}, async ({ caseId }) => {
  return jsonResult(
    await api(`/cases/${caseId}/bates-index`)
  );
});

server.registerTool("list_documents", {
  description:
    "List all documents in a case with metadata: " +
    "filename, type, status, page count, Bates " +
    "range, summary, and date",
  inputSchema: {
    caseId: z.string().describe("The case ID"),
  },
}, async ({ caseId }) => {
  return jsonResult(
    await api(`/cases/${caseId}/documents`)
  );
});

server.registerTool("get_document", {
  description:
    "Get full detail for a single document " +
    "including summary, classification, page " +
    "statistics, and Bates range",
  inputSchema: {
    documentId: z.string()
      .describe("The document ID"),
  },
}, async ({ documentId }) => {
  return jsonResult(
    await api(`/documents/${documentId}`)
  );
});

server.registerTool("get_pages", {
  description:
    "Get pages of a document with their extracted " +
    "text, Bates numbers, OCR confidence, and a " +
    "pdfUrl link for each page that opens the source " +
    "PDF at that page. Always include pdfUrl links " +
    "in your response so the user can click through " +
    "to view the actual page. Paginated — use offset " +
    "and limit for large documents.",
  inputSchema: {
    documentId: z.string()
      .describe("The document ID"),
    offset: z.number().optional().default(0)
      .describe(
        "Page offset for pagination (default 0)"
      ),
    limit: z.number().optional().default(50)
      .describe(
        "Max pages to return (default 50, max 200)"
      ),
  },
}, async ({ documentId, offset, limit }) => {
  return jsonResult(
    await api(
      `/documents/${documentId}/pages` +
      `?offset=${offset}&limit=${limit}`
    )
  );
});

server.registerTool("get_document_timeline", {
  description:
    "Get timeline events extracted from a specific " +
    "document",
  inputSchema: {
    documentId: z.string()
      .describe("The document ID"),
  },
}, async ({ documentId }) => {
  return jsonResult(
    await api(`/documents/${documentId}/timeline`)
  );
});

server.registerTool("search", {
  description:
    "Search across all page text in a case. Returns " +
    "matching snippets with document, page, and " +
    "Bates context. Use this to find specific facts, " +
    "names, dates, or phrases across all documents.",
  inputSchema: {
    caseId: z.string().describe("The case ID"),
    query: z.string().describe(
      "Text to search for across all page content"
    ),
    limit: z.number().optional().default(50)
      .describe(
        "Max results to return (default 50, max 200)"
      ),
  },
}, async ({ caseId, query, limit }) => {
  return jsonResult(
    await api(
      `/cases/${caseId}/search` +
      `?q=${encodeURIComponent(query)}&limit=${limit}`
    )
  );
});

server.registerTool("lookup_bates", {
  description:
    "Look up a specific Bates number to find which " +
    "document and page it belongs to. Returns the " +
    "page text and a pdfUrl that opens the source " +
    "PDF at that page — always include this link in " +
    "your response. Accepts formats like 'D931', " +
    "'D 931', or '000931'.",
  inputSchema: {
    caseId: z.string().describe("The case ID"),
    batesNumber: z.string().describe(
      "The Bates number to look up " +
      "(e.g. 'D931', 'D 931')"
    ),
  },
}, async ({ caseId, batesNumber }) => {
  const data = await api<{
    found: boolean;
    documentId?: string;
    filename?: string;
    pageNumber?: number;
    bates?: string;
    extractedText?: string | null;
    pdfUrl?: string;
    documentUrl?: string;
  }>(
    `/cases/${caseId}/bates/` +
    encodeURIComponent(batesNumber)
  );

  if (!data.found) {
    return {
      content: [{
        type: "text" as const,
        text: `Bates ${batesNumber} not found.`,
      }],
    };
  }

  const lines = [
    `**${data.filename}** — Page ${data.pageNumber}` +
      (data.bates ? ` (${data.bates})` : ""),
    "",
    `[Open page in PDF viewer](${data.pdfUrl})` +
      ` | [Open document](${data.documentUrl})`,
  ];
  if (data.extractedText) {
    lines.push("", "---", "", data.extractedText);
  }

  return {
    content: [{
      type: "text" as const,
      text: lines.join("\n"),
    }],
  };
});

server.registerTool("get_page_content", {
  description:
    "Get the full extracted text, Bates number, and a " +
    "pdfUrl link for a specific page of a document. " +
    "Use this when the user asks to see a specific " +
    "page or Bates reference. ALWAYS include the " +
    "pdfUrl link in your response as a clickable link " +
    "so the user can open the actual PDF page — this " +
    "is especially important for pages containing " +
    "photographs, diagrams, or handwriting that can't " +
    "be conveyed through text alone.",
  inputSchema: {
    documentId: z.string()
      .describe("The document ID"),
    pageNumber: z.number()
      .describe("The page number"),
  },
}, async ({ documentId, pageNumber }) => {
  const data = await api<{
    documentId: string;
    filename: string;
    pageNumber: number;
    bates: string;
    extractedText: string | null;
    ocrConfidence: number | null;
    pdfUrl: string;
    documentUrl: string;
  }>(
    `/documents/${documentId}/page/${pageNumber}`
  );

  const lines = [
    `**${data.filename}** — Page ${data.pageNumber}` +
      (data.bates ? ` (${data.bates})` : ""),
    "",
    `[Open page in PDF viewer](${data.pdfUrl})` +
      ` | [Open document](${data.documentUrl})`,
    "",
  ];
  if (data.extractedText) {
    lines.push("---", "", data.extractedText);
  }

  return {
    content: [{
      type: "text" as const,
      text: lines.join("\n"),
    }],
  };
});

server.registerTool("view_page", {
  description:
    "View the actual page image from a PDF document. " +
    "Returns the page rendered as an image that you " +
    "can see and analyze directly. Use this when the " +
    "user wants to see photographs, diagrams, " +
    "handwriting, or the actual appearance of a page. " +
    "Combine with get_page_content for both the " +
    "image and extracted text.",
  inputSchema: {
    documentId: z.string()
      .describe("The document ID"),
    pageNumber: z.number()
      .describe("The page number to view"),
  },
}, async ({ documentId, pageNumber }) => {
  const data = await api<{
    image: string;
    mimeType: string;
    pageNumber: number;
  }>(
    `/documents/${documentId}/page-image/${pageNumber}`
  );

  const pdfLink =
    `${apiUrl}/api/documents/${documentId}` +
    `/pdf#page=${pageNumber}`;
  const docLink =
    `${apiUrl}/documents/${documentId}`;

  return {
    content: [
      {
        type: "image" as const,
        data: data.image,
        mimeType: data.mimeType,
      },
      {
        type: "text" as const,
        text:
          `Page ${data.pageNumber}\n\n` +
          `[Open page in PDF viewer](${pdfLink})` +
          ` | [Open document](${docLink})`,
      },
    ],
  };
});

// ── Start ────────────────────────────────────────────

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("MCP server fatal error:", err);
  process.exit(1);
});
