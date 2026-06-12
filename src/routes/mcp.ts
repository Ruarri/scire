import { Hono, Context, Next } from "hono";
import crypto from "node:crypto";
import {
  Env,
  CaseRow,
  CaseOverviewRow,
  DocumentRow,
  PageRow,
} from "../types.js";
import { generateId } from "../services/db.js";
import { logger } from "../services/logger.js";
import { externalUrl } from "../services/url.js";
import { formatBates } from "../services/bates.js";
import {
  ensurePdfOnDisk,
  getPdfPath,
  renderPageAsImage,
} from "../services/pdf.js";
import { GoogleDriveService } from "../services/google-drive.js";

const mcp = new Hono<{ Bindings: Env }>();

// ── API Key Auth ─────────────────────────────────────
//
// MCP endpoints use dedicated API keys stored in the
// mcp_api_keys table. Each key has an optional name,
// can be revoked from the Settings UI, and is validated
// via SHA-256 hash on every request.
//
// Clients send the raw key in the X-MCP-Key header.

export function hashKey(raw: string): string {
  return crypto
    .createHash("sha256")
    .update(raw)
    .digest("hex");
}

// Paths that are managed via basic auth, not MCP key
const KEY_MGMT_PATHS = ["/api/mcp/keys"];

function isKeyMgmtRequest(c: Context): boolean {
  return KEY_MGMT_PATHS.some(
    (p) => c.req.path === p || c.req.path.startsWith(p + "/")
  );
}

async function mcpAuth(
  c: Context<{ Bindings: Env }>,
  next: Next
): Promise<Response | void> {
  // Key management endpoints are protected by basic
  // auth, not MCP key auth — skip them here.
  if (isKeyMgmtRequest(c)) {
    return next();
  }

  const key = c.req.header("X-MCP-Key");
  if (!key) {
    return c.json(
      { error: "Missing X-MCP-Key header" },
      401
    );
  }

  const hash = hashKey(key);
  const row = await c.env.DB
    .prepare(
      "SELECT id, name FROM mcp_api_keys WHERE key_hash = ?"
    )
    .bind(hash)
    .first<{ id: string; name: string }>();

  if (!row) {
    return c.json({ error: "Invalid API key" }, 401);
  }

  // Audit log with key identity + query metadata
  const keyLabel = row.name || row.id;
  const q = c.req.query("q");
  const meta = q ? ` q="${q}"` : "";
  logger.info(
    `[mcp] ${c.req.method} ${c.req.path}${meta} [key: ${keyLabel}]`
  );

  return next();
}

mcp.use("*", mcpAuth);

// Block non-GET methods except key management routes.
// This is a read-only API surface.
mcp.use("*", async (c, next) => {
  if (c.req.method !== "GET" && !isKeyMgmtRequest(c)) {
    return c.json(
      { error: "MCP API is read-only" },
      405
    );
  }
  return next();
});

// Helper: build the external base URL for deep links
function baseUrl(c: Context<{ Bindings: Env }>): string {
  return externalUrl(c, "");
}

// ── Key Management ───────────────────────────────────
//
// All key management endpoints are protected by the
// app's basic auth middleware (runs before this router),
// not by MCP key auth.

// List all keys (values masked by default)
mcp.get("/keys", async (c) => {
  const keys = await c.env.DB
    .prepare(
      `SELECT id, name, key_value, created_at
       FROM mcp_api_keys
       ORDER BY created_at DESC`
    )
    .all<{
      id: string;
      name: string;
      key_value: string;
      created_at: string;
    }>();

  return c.json(
    (keys.results || []).map((k) => ({
      id: k.id,
      name: k.name,
      key: k.key_value,
      preview:
        k.key_value.slice(0, 8) + "…" +
        k.key_value.slice(-4),
      createdAt: k.created_at,
    }))
  );
});

// Create a new key
mcp.post("/keys", async (c) => {
  const body = await c.req.json<{ name?: string }>()
    .catch(() => ({ name: "" }));
  const name = (body.name || "").trim();

  const raw =
    `mcp_${crypto.randomBytes(32).toString("hex")}`;
  const hash = hashKey(raw);
  const id = generateId();

  await c.env.DB
    .prepare(
      `INSERT INTO mcp_api_keys
         (id, name, key_value, key_hash)
       VALUES (?, ?, ?, ?)`
    )
    .bind(id, name, raw, hash)
    .run();

  logger.info(
    `[mcp] API key created: ${name || "(unnamed)"}`
  );

  return c.json({ id, name, key: raw });
});

// Revoke a key
mcp.delete("/keys/:id", async (c) => {
  const keyId = c.req.param("id");

  await c.env.DB
    .prepare("DELETE FROM mcp_api_keys WHERE id = ?")
    .bind(keyId)
    .run();

  logger.info(`[mcp] API key revoked: ${keyId}`);
  return c.json({ ok: true });
});

// ── Cases ────────────────────────────────────────────

mcp.get("/cases", async (c) => {
  const cases = await c.env.DB
    .prepare(
      `SELECT c.*,
         (SELECT COUNT(*) FROM documents
          WHERE case_id = c.id) as document_count,
         (SELECT COUNT(*) FROM documents
          WHERE case_id = c.id
            AND status = 'completed') as completed_documents
       FROM cases c
       ORDER BY c.created_at DESC`
    )
    .all<CaseRow & {
      document_count: number;
      completed_documents: number;
    }>();

  const base = baseUrl(c);
  return c.json(
    (cases.results || []).map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      batesPrefix: r.bates_prefix,
      status: r.status,
      documentCount: r.document_count,
      completedDocuments: r.completed_documents,
      url: `${base}/cases/${r.id}`,
      createdAt: r.created_at,
    }))
  );
});

mcp.get("/cases/:id", async (c) => {
  const caseId = c.req.param("id");
  const caseRow = await c.env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(caseId)
    .first<CaseRow>();

  if (!caseRow) return c.json({ error: "Not found" }, 404);

  const stats = await c.env.DB
    .prepare(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN status = 'completed'
           THEN 1 ELSE 0 END) as completed,
         SUM(CASE WHEN status = 'error'
           THEN 1 ELSE 0 END) as errored,
         COALESCE(SUM(page_count), 0) as total_pages
       FROM documents WHERE case_id = ?`
    )
    .bind(caseId)
    .first<{
      total: number;
      completed: number;
      errored: number;
      total_pages: number;
    }>();

  const events = await c.env.DB
    .prepare(
      `SELECT COUNT(*) as cnt
       FROM case_timeline WHERE case_id = ?`
    )
    .bind(caseId)
    .first<{ cnt: number }>();

  const base = baseUrl(c);
  return c.json({
    id: caseRow.id,
    name: caseRow.name,
    description: caseRow.description,
    batesPrefix: caseRow.bates_prefix,
    status: caseRow.status,
    documents: {
      total: stats?.total || 0,
      completed: stats?.completed || 0,
      errored: stats?.errored || 0,
    },
    totalPages: stats?.total_pages || 0,
    timelineEvents: events?.cnt || 0,
    url: `${base}/cases/${caseId}`,
    createdAt: caseRow.created_at,
  });
});

// ── Case Overview ────────────────────────────────────

mcp.get("/cases/:id/overview", async (c) => {
  const caseId = c.req.param("id");
  const row = await c.env.DB
    .prepare(
      `SELECT * FROM case_overviews
       WHERE case_id = ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .bind(caseId)
    .first<CaseOverviewRow>();

  if (!row) {
    return c.json({
      error: "No overview generated yet",
    }, 404);
  }

  const base = baseUrl(c);
  return c.json({
    content: row.content,
    source: row.source,
    model: row.model,
    documentCount: row.document_count,
    url: `${base}/cases/${caseId}/overview`,
    createdAt: row.created_at,
  });
});

// ── Case Timeline ────────────────────────────────────

mcp.get("/cases/:id/timeline", async (c) => {
  const caseId = c.req.param("id");

  // Get latest version
  const latest = await c.env.DB
    .prepare(
      `SELECT version FROM case_timeline
       WHERE case_id = ?
       ORDER BY version DESC LIMIT 1`
    )
    .bind(caseId)
    .first<{ version: string }>();

  if (!latest) {
    return c.json({ events: [], version: null });
  }

  // Prefer merged events; fall back to raw
  const hasMergedMcp = await c.env.DB
    .prepare(
      `SELECT COUNT(*) as cnt FROM case_timeline
       WHERE case_id = ? AND version = ?
         AND is_merged = 1`
    )
    .bind(caseId, latest.version)
    .first<{ cnt: number }>();
  const mf = (hasMergedMcp?.cnt || 0) > 0
    ? "AND is_merged = 1" : "";

  const events = await c.env.DB
    .prepare(
      `SELECT * FROM case_timeline
       WHERE case_id = ? AND version = ?
         ${mf}
       ORDER BY event_date ASC, event_time ASC`
    )
    .bind(caseId, latest.version)
    .all<{
      id: string;
      event_date: string | null;
      event_time: string | null;
      event_location: string | null;
      summary: string;
      notes: string | null;
      individuals: string | null;
      document_type: string | null;
      bates_references: string | null;
    }>();

  const base = baseUrl(c);
  return c.json({
    version: latest.version,
    url: `${base}/cases/${caseId}/timeline`,
    events: (events.results || []).map((e) => ({
      date: e.event_date,
      time: e.event_time,
      location: e.event_location,
      summary: e.summary,
      notes: e.notes,
      individuals: e.individuals,
      documentType: e.document_type,
      batesReferences: e.bates_references,
    })),
  });
});

// ── Individuals ──────────────────────────────────────

mcp.get("/cases/:id/individuals", async (c) => {
  const caseId = c.req.param("id");

  // Get latest timeline version
  const latest = await c.env.DB
    .prepare(
      `SELECT version FROM case_timeline
       WHERE case_id = ?
       ORDER BY version DESC LIMIT 1`
    )
    .bind(caseId)
    .first<{ version: string }>();

  if (!latest) {
    return c.json({ individuals: [], groups: [] });
  }

  // Collect raw individual names from timeline events
  const events = await c.env.DB
    .prepare(
      `SELECT individuals, summary, event_date,
              bates_references
       FROM case_timeline
       WHERE case_id = ? AND version = ?
         AND individuals IS NOT NULL
         AND individuals != ''`
    )
    .bind(caseId, latest.version)
    .all<{
      individuals: string;
      summary: string;
      event_date: string | null;
      bates_references: string | null;
    }>();

  // Build per-individual reference list
  const individualsMap = new Map<
    string,
    {
      events: Array<{
        summary: string;
        date: string | null;
        batesReferences: string | null;
      }>;
    }
  >();

  for (const ev of events.results || []) {
    const names = ev.individuals
      .split(";")
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s !== "?");

    for (const name of names) {
      const entry = individualsMap.get(name) || {
        events: [],
      };
      entry.events.push({
        summary: ev.summary,
        date: ev.event_date,
        batesReferences: ev.bates_references,
      });
      individualsMap.set(name, entry);
    }
  }

  // Get dedup groups if available
  const key =
    `individual_dedup_${caseId}_${latest.version}`;
  const dedupRow = await c.env.DB
    .prepare(
      "SELECT value FROM settings WHERE key = ?"
    )
    .bind(key)
    .first<{ value: string }>();

  const groups = dedupRow
    ? JSON.parse(dedupRow.value)
    : [];

  const base = baseUrl(c);
  const individuals = Array.from(
    individualsMap.entries()
  ).map(([name, data]) => ({
    name,
    mentionCount: data.events.length,
    events: data.events,
  }));

  individuals.sort(
    (a, b) => b.mentionCount - a.mentionCount
  );

  return c.json({
    url: `${base}/cases/${caseId}/individuals`,
    individuals,
    dedupGroups: groups,
  });
});

// ── Bates Index ──────────────────────────────────────

mcp.get("/cases/:id/bates-index", async (c) => {
  const caseId = c.req.param("id");

  const docs = await c.env.DB
    .prepare(
      `SELECT d.id, d.filename, d.document_type,
              d.has_bates_range,
              MIN(p.bates_seq) as first_bates_seq,
              MAX(p.bates_seq) as last_bates_seq,
              MIN(p.bates_number) as first_bates_number,
              MAX(p.bates_number) as last_bates_number,
              COUNT(p.id) as page_count
       FROM documents d
       LEFT JOIN pages p
         ON p.document_id = d.id
         AND p.bates_seq IS NOT NULL
       WHERE d.case_id = ?
       GROUP BY d.id
       ORDER BY MIN(p.bates_seq) ASC, d.filename ASC`
    )
    .bind(caseId)
    .all<{
      id: string;
      filename: string;
      document_type: string | null;
      has_bates_range: number;
      first_bates_seq: number | null;
      last_bates_seq: number | null;
      first_bates_number: string | null;
      last_bates_number: string | null;
      page_count: number;
    }>();

  const base = baseUrl(c);
  return c.json(
    (docs.results || []).map((d) => ({
      documentId: d.id,
      filename: d.filename,
      documentType: d.document_type,
      hasBatesRange: d.has_bates_range === 1,
      firstBates: d.first_bates_number,
      lastBates: d.last_bates_number,
      firstBatesSeq: d.first_bates_seq,
      lastBatesSeq: d.last_bates_seq,
      pageCount: d.page_count,
      url: `${base}/documents/${d.id}`,
    }))
  );
});

// ── Documents ────────────────────────────────────────

mcp.get("/cases/:id/documents", async (c) => {
  const caseId = c.req.param("id");

  const docs = await c.env.DB
    .prepare(
      `SELECT d.*,
         (SELECT COUNT(*) FROM pages
          WHERE document_id = d.id) as total_pages,
         (SELECT COUNT(*) FROM pages
          WHERE document_id = d.id
            AND status = 'completed') as completed_pages,
         (SELECT MIN(bates_number) FROM pages
          WHERE document_id = d.id
            AND bates_seq IS NOT NULL) as first_bates,
         (SELECT MAX(bates_number) FROM pages
          WHERE document_id = d.id
            AND bates_seq IS NOT NULL) as last_bates
       FROM documents d
       WHERE d.case_id = ?
       ORDER BY d.filename`
    )
    .bind(caseId)
    .all<DocumentRow & {
      total_pages: number;
      completed_pages: number;
      first_bates: string | null;
      last_bates: string | null;
    }>();

  const base = baseUrl(c);
  return c.json(
    (docs.results || []).map((d) => ({
      id: d.id,
      filename: d.filename,
      documentType: d.document_type,
      summary: d.summary,
      status: d.status,
      pipelineStage: d.pipeline_stage,
      pageCount: d.page_count,
      totalPages: d.total_pages,
      completedPages: d.completed_pages,
      hasBatesRange: d.has_bates_range === 1,
      firstBates: d.first_bates,
      lastBates: d.last_bates,
      documentDate: d.document_date,
      author: d.author,
      url: `${base}/documents/${d.id}`,
    }))
  );
});

mcp.get("/documents/:id", async (c) => {
  const docId = c.req.param("id");

  const doc = await c.env.DB
    .prepare("SELECT * FROM documents WHERE id = ?")
    .bind(docId)
    .first<DocumentRow>();

  if (!doc) return c.json({ error: "Not found" }, 404);

  const pageStats = await c.env.DB
    .prepare(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN status = 'completed'
           THEN 1 ELSE 0 END) as completed,
         SUM(CASE WHEN bates_flagged = 1
           THEN 1 ELSE 0 END) as flagged,
         MIN(bates_number) as first_bates,
         MAX(bates_number) as last_bates,
         ROUND(CAST(AVG(ocr_confidence) AS NUMERIC), 2)
           as avg_confidence
       FROM pages WHERE document_id = ?`
    )
    .bind(docId)
    .first<{
      total: number;
      completed: number;
      flagged: number;
      first_bates: string | null;
      last_bates: string | null;
      avg_confidence: number | null;
    }>();

  const base = baseUrl(c);
  return c.json({
    id: doc.id,
    caseId: doc.case_id,
    filename: doc.filename,
    mimeType: doc.mime_type,
    documentType: doc.document_type,
    summary: doc.summary,
    status: doc.status,
    pipelineStage: doc.pipeline_stage,
    pageCount: doc.page_count,
    hasBatesRange: doc.has_bates_range === 1,
    documentDate: doc.document_date,
    author: doc.author,
    validationNotes: doc.validation_notes,
    pages: {
      total: pageStats?.total || 0,
      completed: pageStats?.completed || 0,
      flagged: pageStats?.flagged || 0,
      firstBates: pageStats?.first_bates,
      lastBates: pageStats?.last_bates,
      avgOcrConfidence: pageStats?.avg_confidence,
    },
    url: `${base}/documents/${doc.id}`,
    caseUrl: `${base}/cases/${doc.case_id}`,
    createdAt: doc.created_at,
  });
});

// ── Pages ────────────────────────────────────────────

mcp.get("/documents/:id/pages", async (c) => {
  const docId = c.req.param("id");
  const limit = Math.min(
    parseInt(c.req.query("limit") || "50", 10),
    200
  );
  const offset = parseInt(
    c.req.query("offset") || "0",
    10
  );

  const doc = await c.env.DB
    .prepare(
      "SELECT id, case_id, filename FROM documents WHERE id = ?"
    )
    .bind(docId)
    .first<{
      id: string;
      case_id: string;
      filename: string;
    }>();

  if (!doc) return c.json({ error: "Not found" }, 404);

  const total = await c.env.DB
    .prepare(
      "SELECT COUNT(*) as cnt FROM pages WHERE document_id = ?"
    )
    .bind(docId)
    .first<{ cnt: number }>();

  const pages = await c.env.DB
    .prepare(
      `SELECT * FROM pages
       WHERE document_id = ?
       ORDER BY page_number
       LIMIT ? OFFSET ?`
    )
    .bind(docId, limit, offset)
    .all<PageRow>();

  const base = baseUrl(c);
  return c.json({
    documentId: doc.id,
    filename: doc.filename,
    total: total?.cnt || 0,
    limit,
    offset,
    url: `${base}/documents/${doc.id}`,
    pages: (pages.results || []).map((p) => ({
      pageNumber: p.page_number,
      bates: formatBates(p.bates_prefix, p.bates_number),
      batesNumber: p.bates_number,
      batesPrefix: p.bates_prefix,
      batesSeq: p.bates_seq,
      extractedText: p.extracted_text,
      hasBatesNumber: p.has_bates_number === 1,
      ocrConfidence: p.ocr_confidence,
      status: p.status,
      pdfUrl:
        `${base}/api/documents/${doc.id}/pdf#page=${p.page_number}`,
    })),
  });
});

// ── Document Timeline ────────────────────────────────

mcp.get("/documents/:id/timeline", async (c) => {
  const docId = c.req.param("id");

  const doc = await c.env.DB
    .prepare(
      "SELECT id, case_id, filename FROM documents WHERE id = ?"
    )
    .bind(docId)
    .first<{
      id: string;
      case_id: string;
      filename: string;
    }>();

  if (!doc) return c.json({ error: "Not found" }, 404);

  const events = await c.env.DB
    .prepare(
      `SELECT * FROM timeline_events
       WHERE document_id = ?
       ORDER BY event_date ASC, event_time ASC`
    )
    .bind(docId)
    .all<{
      id: string;
      event_date: string | null;
      event_time: string | null;
      event_location: string | null;
      event_description: string;
      notes: string | null;
      individuals: string | null;
      document_type: string | null;
      bates_references: string | null;
      source_page_numbers: string | null;
    }>();

  const base = baseUrl(c);
  return c.json({
    documentId: doc.id,
    filename: doc.filename,
    url: `${base}/documents/${doc.id}`,
    events: (events.results || []).map((e) => ({
      date: e.event_date,
      time: e.event_time,
      location: e.event_location,
      description: e.event_description,
      notes: e.notes,
      individuals: e.individuals,
      documentType: e.document_type,
      batesReferences: e.bates_references,
      sourcePageNumbers: e.source_page_numbers,
    })),
  });
});

// ── Search ───────────────────────────────────────────

mcp.get("/cases/:id/search", async (c) => {
  const caseId = c.req.param("id");
  const q = (c.req.query("q") || "").trim();
  if (!q) {
    return c.json(
      { error: "Query parameter 'q' is required" },
      400
    );
  }

  const limit = Math.min(
    parseInt(c.req.query("limit") || "50", 10),
    200
  );
  const qLike = `%${q}%`;

  const pages = await c.env.DB
    .prepare(
      `SELECT
         p.document_id,
         p.page_number,
         p.bates_number,
         p.bates_prefix,
         p.extracted_text,
         d.filename,
         d.document_type
       FROM pages p
       JOIN documents d ON p.document_id = d.id
       WHERE d.case_id = ?
         AND p.extracted_text LIKE ?
       ORDER BY d.filename, p.page_number
       LIMIT ?`
    )
    .bind(caseId, qLike, limit)
    .all<{
      document_id: string;
      page_number: number;
      bates_number: string | null;
      bates_prefix: string | null;
      extracted_text: string | null;
      filename: string;
      document_type: string | null;
    }>();

  const WINDOW = 200;
  const base = baseUrl(c);
  const hits = (pages.results || []).map((p) => {
    const text = p.extracted_text || "";
    const lower = text.toLowerCase();
    const idx = lower.indexOf(q.toLowerCase());
    let snippet = "";
    if (idx >= 0) {
      const start = Math.max(0, idx - WINDOW);
      const end = Math.min(
        text.length,
        idx + q.length + WINDOW
      );
      snippet =
        (start > 0 ? "…" : "") +
        text.slice(start, end) +
        (end < text.length ? "…" : "");
    } else {
      snippet = text.slice(0, WINDOW * 2);
    }
    return {
      documentId: p.document_id,
      filename: p.filename,
      documentType: p.document_type,
      pageNumber: p.page_number,
      bates: formatBates(
        p.bates_prefix, p.bates_number
      ),
      batesNumber: p.bates_number,
      snippet,
      documentUrl: `${base}/documents/${p.document_id}`,
    };
  });

  return c.json({
    query: q,
    total: hits.length,
    hits,
  });
});

// ── Bates Lookup ─────────────────────────────────────

mcp.get("/cases/:id/bates/:batesNum", async (c) => {
  const caseId = c.req.param("id");
  const batesNum = c.req.param("batesNum");

  // Try prefix + number (e.g. "D931" or "D 931")
  const match = batesNum.match(
    /^([A-Za-z]+)\s*(\d+)$/
  );
  if (match) {
    const prefix = match[1].toUpperCase();
    const seq = parseInt(match[2], 10);

    const page = await c.env.DB
      .prepare(
        `SELECT p.*, d.filename, d.document_type
         FROM pages p
         JOIN documents d ON p.document_id = d.id
         WHERE d.case_id = ?
           AND p.bates_prefix = ?
           AND p.bates_seq = ?`
      )
      .bind(caseId, prefix, seq)
      .first<PageRow & {
        filename: string;
        document_type: string | null;
      }>();

    if (page) {
      const base = baseUrl(c);
      return c.json({
        found: true,
        documentId: page.document_id,
        filename: page.filename,
        documentType: page.document_type,
        pageNumber: page.page_number,
        bates: formatBates(
          page.bates_prefix, page.bates_number
        ),
        batesNumber: page.bates_number,
        batesPrefix: page.bates_prefix,
        extractedText: page.extracted_text,
        pdfUrl:
          `${base}/api/documents/${page.document_id}/pdf#page=${page.page_number}`,
        documentUrl:
          `${base}/documents/${page.document_id}`,
      });
    }
  }

  // Fallback: text search by number
  const padded = batesNum.replace(/\D/g, "")
    .padStart(6, "0");
  const page = await c.env.DB
    .prepare(
      `SELECT p.*, d.filename, d.document_type
       FROM pages p
       JOIN documents d ON p.document_id = d.id
       WHERE d.case_id = ?
         AND p.bates_number = ?`
    )
    .bind(caseId, padded)
    .first<PageRow & {
      filename: string;
      document_type: string | null;
    }>();

  if (!page) {
    return c.json({ found: false, error: "Not found" }, 404);
  }

  const base = baseUrl(c);
  return c.json({
    found: true,
    documentId: page.document_id,
    filename: page.filename,
    documentType: page.document_type,
    pageNumber: page.page_number,
    bates: formatBates(
      page.bates_prefix, page.bates_number
    ),
    batesNumber: page.bates_number,
    batesPrefix: page.bates_prefix,
    extractedText: page.extracted_text,
    pdfUrl:
      `${base}/api/documents/${page.document_id}/pdf#page=${page.page_number}`,
    documentUrl:
      `${base}/documents/${page.document_id}`,
  });
});

// ── Page Content (for Claude Desktop) ────────────────

mcp.get("/documents/:id/page/:pageNum", async (c) => {
  const docId = c.req.param("id");
  const pageNum = parseInt(c.req.param("pageNum"), 10);

  if (!Number.isFinite(pageNum) || pageNum < 1) {
    return c.json({ error: "Invalid page number" }, 400);
  }

  const doc = await c.env.DB
    .prepare(
      "SELECT id, case_id, filename, page_count FROM documents WHERE id = ?"
    )
    .bind(docId)
    .first<{
      id: string;
      case_id: string;
      filename: string;
      page_count: number | null;
    }>();

  if (!doc) return c.json({ error: "Not found" }, 404);

  if (doc.page_count && pageNum > doc.page_count) {
    return c.json({
      error: `Page ${pageNum} exceeds document page count (${doc.page_count})`,
    }, 404);
  }

  const page = await c.env.DB
    .prepare(
      `SELECT page_number, bates_number, bates_prefix,
              bates_seq, extracted_text, ocr_confidence
       FROM pages
       WHERE document_id = ? AND page_number = ?`
    )
    .bind(docId, pageNum)
    .first<{
      page_number: number;
      bates_number: string | null;
      bates_prefix: string | null;
      bates_seq: number | null;
      extracted_text: string | null;
      ocr_confidence: number | null;
    }>();

  if (!page) {
    return c.json({ error: "Page not found" }, 404);
  }

  const base = baseUrl(c);
  return c.json({
    documentId: doc.id,
    filename: doc.filename,
    pageNumber: page.page_number,
    bates: formatBates(
      page.bates_prefix, page.bates_number
    ),
    batesNumber: page.bates_number,
    batesPrefix: page.bates_prefix,
    extractedText: page.extracted_text,
    ocrConfidence: page.ocr_confidence,
    pdfUrl:
      `${base}/api/documents/${doc.id}/pdf#page=${pageNum}`,
    documentUrl: `${base}/documents/${doc.id}`,
  });
});

// ── Page Image (PNG for Claude Desktop) ──────────────
//
// Returns a single page rendered as a PNG image.
// Claude Desktop can display this inline. The MCP
// server fetches this as binary and wraps it in an
// MCP image content block.

mcp.get(
  "/documents/:id/page-image/:page",
  async (c) => {
    const docId = c.req.param("id");
    const pageNum = parseInt(
      c.req.param("page"), 10
    );

    if (!Number.isFinite(pageNum) || pageNum < 1) {
      return c.json(
        { error: "Invalid page number" },
        400
      );
    }

    const doc = await c.env.DB
      .prepare(
        `SELECT id, google_drive_file_id, page_count
         FROM documents WHERE id = ?`
      )
      .bind(docId)
      .first<{
        id: string;
        google_drive_file_id: string;
        page_count: number | null;
      }>();

    if (!doc) {
      return c.json({ error: "Not found" }, 404);
    }

    if (doc.page_count && pageNum > doc.page_count) {
      return c.json({
        error: `Page ${pageNum} exceeds page count`,
      }, 404);
    }

    // Ensure PDF is on disk
    let pdfPath = await getPdfPath(docId);
    if (!pdfPath) {
      const drive = new GoogleDriveService(c.env);
      pdfPath = await ensurePdfOnDisk(
        docId,
        () => drive.downloadFile(
          doc.google_drive_file_id
        )
      );
    }

    const { bytes, mimeType } = await renderPageAsImage(
      pdfPath, pageNum, { format: "jpeg", dpi: 150 }
    );

    // Return as base64 JSON — the MCP server
    // wraps this in an image content block.
    return c.json({
      image: Buffer.from(bytes).toString("base64"),
      mimeType,
      pageNumber: pageNum,
    });
  }
);

export default mcp;
