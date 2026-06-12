import { Hono } from "hono";
import {
  Env,
  CaseRow,
  CaseOverviewRow,
  DocumentRow,
  PageRow,
  SyncMessage,
  DocumentMessage,
  OcrMessage,
  CaseTimelineMessage,
  CaseOverviewMessage,
  DocBatesValidateMessage,
} from "../types.js";
import { generateId } from "../services/db.js";
import { GoogleDriveService } from "../services/google-drive.js";
import { logger } from "../services/logger.js";
import {
  detectBatesFormat,
  formatBates,
  parseBates,
} from "../services/bates.js";
import { recordBatesChange } from "../services/bates-history.js";
import { ClaudeService } from "../services/claude.js";
import { externalUrl } from "../services/url.js";
import {
  ensurePdfOnDisk,
  getPdfPath,
} from "../services/pdf.js";

const api = new Hono<{ Bindings: Env }>();

// ── Cases ─────────────────────────────────────────────

api.get("/cases", async (c) => {
  const cases = await c.env.DB
    .prepare(
      "SELECT * FROM cases ORDER BY created_at DESC"
    )
    .all<CaseRow>();
  return c.json(cases.results);
});

api.post("/cases", async (c) => {
  const body = await c.req.json<{
    name: string;
    description?: string;
    googleDriveFolderId: string;
  }>();

  // Extract folder ID from full URL if pasted
  let folderId = body.googleDriveFolderId.trim();
  const urlMatch = folderId.match(
    /\/folders\/([a-zA-Z0-9_-]+)/
  );
  if (urlMatch) {
    folderId = urlMatch[1];
  }

  const id = generateId();
  await c.env.DB
    .prepare(
      `INSERT INTO cases
       (id, name, description, google_drive_folder_id)
       VALUES (?, ?, ?, ?)`
    )
    .bind(
      id,
      body.name,
      body.description || null,
      folderId
    )
    .run();

  // Auto-trigger first sync
  await c.env.SYNC_QUEUE.send({
    type: "sync",
    caseId: id,
  } satisfies SyncMessage);

  logger.info(`[api] Case created: ${body.name} (folder: ${body.googleDriveFolderId})`);
  return c.json({ id }, 201);
});

api.get("/cases/:id", async (c) => {
  const caseRow = await c.env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(c.req.param("id"))
    .first<CaseRow>();

  if (!caseRow) return c.json({ error: "Not found" }, 404);
  return c.json(caseRow);
});

api.put("/cases/:id", async (c) => {
  const caseId = c.req.param("id");
  const body = await c.req.json<{
    name?: string;
    description?: string;
  }>();

  const sets: string[] = [];
  const vals: unknown[] = [];
  if (body.name !== undefined) {
    sets.push("name = ?");
    vals.push(body.name);
  }
  if (body.description !== undefined) {
    sets.push("description = ?");
    vals.push(body.description || null);
  }
  if (sets.length === 0) {
    return c.json({ error: "Nothing to update" }, 400);
  }
  sets.push("updated_at = datetime('now')");
  vals.push(caseId);

  await c.env.DB
    .prepare(
      `UPDATE cases SET ${sets.join(", ")} WHERE id = ?`
    )
    .bind(...vals)
    .run();

  return c.json({ ok: true });
});

api.delete("/cases/:id", async (c) => {
  await c.env.DB
    .prepare("DELETE FROM cases WHERE id = ?")
    .bind(c.req.param("id"))
    .run();
  return c.json({ ok: true });
});

// ── Sync (trigger Google Drive sync for a case) ──────

api.post("/cases/:id/sync", async (c) => {
  const force =
    c.req.query("force") === "true";
  const caseId = c.req.param("id");

  const caseRow = await c.env.DB
    .prepare("SELECT id FROM cases WHERE id = ?")
    .bind(caseId)
    .first();

  if (!caseRow) return c.json({ error: "Not found" }, 404);

  await c.env.SYNC_QUEUE.send({
    type: "sync",
    caseId,
    force,
  } satisfies SyncMessage);

  logger.info(`[api] Sync queued for case ${caseId}${force ? " (force)" : ""}`);
  return c.json({ queued: true, caseId });
});

api.post("/cases/:id/generate-timeline", async (c) => {
  const caseId = c.req.param("id");
  const caseRow = await c.env.DB
    .prepare("SELECT id FROM cases WHERE id = ?")
    .bind(caseId)
    .first();

  if (!caseRow) return c.json({ error: "Not found" }, 404);

  // Check for already-running timeline generation
  const existing = await c.env.DB
    .prepare(
      `SELECT COUNT(*) as cnt FROM job_queue
       WHERE payload LIKE '%"case_timeline"%'
         AND payload LIKE ?
         AND status IN ('pending', 'processing')`
    )
    .bind(`%${caseId}%`)
    .first<{ cnt: number }>();

  if (existing && existing.cnt > 0) {
    return c.json({
      error: "Timeline generation already in progress",
    }, 409);
  }

  const version = new Date().toISOString();

  // Queue one job per document, sorted by page count
  // ascending — small focused docs first so their Bates
  // pages get claimed before large compilations
  const docs = await c.env.DB
    .prepare(
      `SELECT id, COALESCE(page_count, 0) as pc
       FROM documents
       WHERE case_id = ? AND status = 'completed'
       ORDER BY pc ASC`
    )
    .bind(caseId)
    .all<{ id: string; pc: number }>();

  const docIds = docs.results || [];
  for (const doc of docIds) {
    await c.env.TIMELINE_QUEUE.send({
      type: "case_timeline",
      caseId,
      documentId: doc.id,
      version,
      order: 0,
    } satisfies CaseTimelineMessage);
  }

  // Queue timeline merge to run after all per-doc
  // timeline jobs finish. Merge deduplicates events
  // across documents, then queues individual dedup.
  await c.env.TIMELINE_QUEUE.send({
    type: "merge_timeline",
    caseId,
    version,
  });

  logger.info(
    `[api] Case timeline: ${docIds.length} jobs + dedup queued for ${caseId} (v${version})`
  );
  return c.json({
    queued: true,
    caseId,
    version,
    documents: docIds.length,
  });
});

// ── Document summary + classification ─────────────────

api.post("/documents/:id/generate-summary", async (c) => {
  const docId = c.req.param("id");
  const doc = await c.env.DB
    .prepare("SELECT id, filename FROM documents WHERE id = ?")
    .bind(docId)
    .first<{ id: string; filename: string }>();
  if (!doc) return c.json({ error: "Not found" }, 404);

  await c.env.TIMELINE_QUEUE.send({
    type: "summary",
    documentId: docId,
    force: true,
  });
  await c.env.TIMELINE_QUEUE.send({
    type: "classify_document",
    documentId: docId,
    force: true,
  });

  logger.info(
    `[api] Summary + classify queued for ${doc.filename}`
  );
  return c.json({ queued: true, documentId: docId });
});

// ── Case Overview ─────────────────────────────────────

api.post("/cases/:id/generate-overview", async (c) => {
  const caseId = c.req.param("id");
  const caseRow = await c.env.DB
    .prepare("SELECT id FROM cases WHERE id = ?")
    .bind(caseId)
    .first();

  if (!caseRow) return c.json({ error: "Not found" }, 404);

  // Don't double-queue — overview generation is slow and
  // re-running it while one is already in flight just
  // produces two near-identical versions.
  const existing = await c.env.DB
    .prepare(
      `SELECT COUNT(*) as cnt FROM job_queue
       WHERE payload LIKE '%"type":"case_overview"%'
         AND payload LIKE ?
         AND status IN ('pending', 'processing')`
    )
    .bind(`%${caseId}%`)
    .first<{ cnt: number }>();

  if (existing && existing.cnt > 0) {
    return c.json({
      error: "Case overview generation already in progress",
    }, 409);
  }

  await c.env.SYNC_QUEUE.send({
    type: "case_overview",
    caseId,
  } satisfies CaseOverviewMessage);

  logger.info(
    `[api] Case overview queued for ${caseId}`
  );
  return c.json({ queued: true, caseId });
});

api.get("/cases/:id/overviews", async (c) => {
  const caseId = c.req.param("id");
  const rows = await c.env.DB
    .prepare(
      `SELECT * FROM case_overviews
       WHERE case_id = ?
       ORDER BY created_at DESC`
    )
    .bind(caseId)
    .all<CaseOverviewRow>();
  return c.json(rows.results || []);
});

api.get("/cases/:id/overview-progress", async (c) => {
  const caseId = c.req.param("id");
  const job = await c.env.DB
    .prepare(
      `SELECT status FROM job_queue
       WHERE payload LIKE '%"type":"case_overview"%'
         AND payload LIKE ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .bind(`%${caseId}%`)
    .first<{ status: string }>();

  const generating =
    job?.status === "pending" ||
    job?.status === "processing";

  const stats = await c.env.DB
    .prepare(
      `SELECT
         COUNT(*) as total,
         SUM(CASE WHEN summary IS NOT NULL
           AND summary != '' THEN 1 ELSE 0 END)
           as summarized,
         SUM(CASE WHEN document_type IS NOT NULL
           AND document_type != '' THEN 1 ELSE 0 END)
           as classified
       FROM documents WHERE case_id = ?`
    )
    .bind(caseId)
    .first<{
      total: number;
      summarized: number;
      classified: number;
    }>();

  return c.json({
    generating,
    jobStatus: job?.status || null,
    docsTotal: stats?.total || 0,
    docsSummarized: stats?.summarized || 0,
    docsClassified: stats?.classified || 0,
  });
});

api.get("/cases/:id/overview", async (c) => {
  const caseId = c.req.param("id");
  const row = await c.env.DB
    .prepare(
      `SELECT * FROM case_overviews
       WHERE case_id = ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .bind(caseId)
    .first<CaseOverviewRow>();
  if (!row) return c.json({ error: "No overview yet" }, 404);
  return c.json(row);
});

api.put("/cases/:id/overview", async (c) => {
  const caseId = c.req.param("id");
  const body = await c.req.json<{ content: string; notes?: string }>();
  if (!body.content || !body.content.trim()) {
    return c.json({ error: "Content required" }, 400);
  }

  const caseRow = await c.env.DB
    .prepare("SELECT id FROM cases WHERE id = ?")
    .bind(caseId)
    .first();
  if (!caseRow) return c.json({ error: "Not found" }, 404);

  const id = generateId();
  await c.env.DB
    .prepare(
      `INSERT INTO case_overviews
       (id, case_id, content, source, notes)
       VALUES (?, ?, ?, 'manual', ?)`
    )
    .bind(id, caseId, body.content, body.notes || null)
    .run();

  return c.json({ id, caseId });
});

// ── Bates override from filename ──────────────────────
//
// For docs where OCR misread the Bates stamps but the
// filename clearly contains the starting number (e.g.
// "0700-2018 11 28 -AB.pdf" → start at 000700), this
// endpoint forces sequential Bates from that start value.
// Records every change in bates_history (source='manual')
// so it's fully auditable and reversible.

api.post(
  "/documents/:id/override-bates",
  async (c) => {
    const docId = c.req.param("id");
    const body = await c.req.json<{
      startBates?: number;
      segments?: Array<{
        startPage: number;
        endPage: number;
        startBates: number;
      }>;
    }>();

    // Accept either a single startBates (applies to all
    // pages) or an array of segments (each with a page
    // range + starting Bates). Multi-segment handles docs
    // like WDNY that have multiple Bates sub-ranges.
    const segments: Array<{
      startPage: number;
      endPage: number;
      startBates: number;
    }> = [];

    if (body.segments && body.segments.length > 0) {
      for (const s of body.segments) {
        if (
          !s.startBates ||
          !Number.isInteger(s.startBates) ||
          !s.startPage ||
          !s.endPage
        ) {
          return c.json(
            {
              error:
                "Each segment needs startPage, endPage, startBates (integers)",
            },
            400
          );
        }
        segments.push(s);
      }
    } else if (
      body.startBates &&
      Number.isInteger(body.startBates)
    ) {
      // Legacy single-range mode
      const doc = await c.env.DB
        .prepare(
          "SELECT page_count FROM documents WHERE id = ?"
        )
        .bind(docId)
        .first<{ page_count: number }>();
      segments.push({
        startPage: 1,
        endPage: doc?.page_count || 9999,
        startBates: body.startBates,
      });
    } else {
      return c.json(
        {
          error:
            "Provide startBates (single range) or segments (multi-range)",
        },
        400
      );
    }

    const doc = await c.env.DB
      .prepare(
        "SELECT id, filename, page_count FROM documents WHERE id = ?"
      )
      .bind(docId)
      .first<{
        id: string;
        filename: string;
        page_count: number;
      }>();

    if (!doc) {
      return c.json({ error: "Not found" }, 404);
    }

    const pages = await c.env.DB
      .prepare(
        `SELECT page_number, bates_number, bates_seq
         FROM pages WHERE document_id = ?
         ORDER BY page_number`
      )
      .bind(docId)
      .all<{
        page_number: number;
        bates_number: string | null;
        bates_seq: number | null;
      }>();

    let changed = 0;
    for (const p of pages.results || []) {
      // Find which segment this page belongs to
      const seg = segments.find(
        (s) =>
          p.page_number >= s.startPage &&
          p.page_number <= s.endPage
      );
      if (!seg) continue;

      const newSeq =
        seg.startBates +
        (p.page_number - seg.startPage);
      const newBates = String(newSeq).padStart(6, "0");
      if (p.bates_seq === newSeq) continue;

      await c.env.DB
        .prepare(
          `INSERT INTO bates_history
           (id, document_id, page_number, source,
            previous_bates_number, previous_bates_seq,
            new_bates_number, new_bates_seq, notes)
           VALUES (?, ?, ?, 'manual', ?, ?, ?, ?, ?)`
        )
        .bind(
          generateId(),
          docId,
          p.page_number,
          p.bates_number,
          p.bates_seq,
          newBates,
          newSeq,
          `Bates override via API: ${doc.filename}`
        )
        .run();

      await c.env.DB
        .prepare(
          `UPDATE pages
           SET bates_number = ?,
               bates_seq = ?,
               has_bates_number = 1,
               bates_flagged = 0,
               updated_at = datetime('now')
           WHERE document_id = ? AND page_number = ?`
        )
        .bind(newBates, newSeq, docId, p.page_number)
        .run();
      changed++;
    }

    // Build detail string
    const segDetail = segments
      .map(
        (s) =>
          `pp${s.startPage}–${s.endPage} → ${String(s.startBates).padStart(6, "0")}+`
      )
      .join("; ");

    await c.env.DB
      .prepare(
        `UPDATE documents
         SET pipeline_stage = 'bates_validated',
             status = 'completed',
             error_message = NULL,
             validation_notes = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(
        JSON.stringify([
          {
            type: segments.length > 1
              ? "multi_segment"
              : "manual_override",
            pages: [],
            detail: `Bates forced: ${segDetail}. Prior OCR values in bates_history.`,
            ...(segments.length > 1
              ? {
                  segments: segments.map((s) => ({
                    startPage: s.startPage,
                    endPage: s.endPage,
                    startSeq: s.startBates,
                    endSeq:
                      s.startBates +
                      (s.endPage - s.startPage),
                    offset:
                      s.startBates - s.startPage,
                  })),
                }
              : {}),
          },
        ]),
        docId
      )
      .run();

    logger.info(
      `[api] Bates override: ${doc.filename} → ${segments.length} segment(s), ${changed} pages changed`
    );
    return c.json({
      ok: true,
      filename: doc.filename,
      segments: segments.length,
      pagesChanged: changed,
    });
  }
);

// Accept a doc's current Bates as-is (bypass validation)
// for docs where there's no clear filename hint and manual
// review has confirmed the values are acceptable.
api.post(
  "/documents/:id/accept-bates",
  async (c) => {
    const docId = c.req.param("id");
    const doc = await c.env.DB
      .prepare(
        "SELECT id, filename FROM documents WHERE id = ?"
      )
      .bind(docId)
      .first<{ id: string; filename: string }>();
    if (!doc) {
      return c.json({ error: "Not found" }, 404);
    }

    await c.env.DB
      .prepare(
        `UPDATE documents
         SET pipeline_stage = 'bates_validated',
             status = 'completed',
             error_message = NULL,
             validation_notes = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(
        JSON.stringify([
          {
            type: "manual_override",
            pages: [],
            detail:
              "Bates accepted as-is via manual review.",
          },
        ]),
        docId
      )
      .run();

    logger.info(
      `[api] Bates accepted: ${doc.filename}`
    );
    return c.json({ ok: true, filename: doc.filename });
  }
);

// Toggle whether a doc has a Bates range. Every doc
// starts with has_bates_range=1 and the pipeline always
// attempts extraction. If extraction fails, the operator
// can toggle it off (production cover letters, TOCs,
// non-Bates attachments). Toggling back on re-queues
// Bates extraction. One toggle, one endpoint.
api.put(
  "/documents/:id/bates-range",
  async (c) => {
    const docId = c.req.param("id");
    const body = await c.req.json<{
      hasBatesRange: boolean;
    }>();
    const enabled = !!body.hasBatesRange;

    const doc = await c.env.DB
      .prepare(
        "SELECT id, filename, summary, has_bates_range FROM documents WHERE id = ?"
      )
      .bind(docId)
      .first<{
        id: string;
        filename: string;
        summary: string | null;
        has_bates_range: number;
      }>();
    if (!doc) {
      return c.json({ error: "Not found" }, 404);
    }

    if (enabled) {
      // ── Toggle ON: re-extract Bates ────────────────
      await c.env.DB
        .prepare(
          `UPDATE documents
           SET has_bates_range = 1,
               pipeline_stage = 'ingested',
               status = 'processing',
               error_message = NULL,
               validation_notes = NULL,
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(docId)
        .run();

      await c.env.PAGE_QUEUE.send({
        type: "bates_extract",
        documentId: docId,
        force: true,
      });

      logger.info(
        `[api] Bates range ON: ${doc.filename} — re-queued extraction`
      );
    } else {
      // ── Toggle OFF: clear Bates, advance to ready ──
      // Audit trail for cleared pages
      const pages = await c.env.DB
        .prepare(
          `SELECT page_number, bates_number, bates_seq
           FROM pages WHERE document_id = ?
             AND bates_number IS NOT NULL`
        )
        .bind(docId)
        .all<{
          page_number: number;
          bates_number: string | null;
          bates_seq: number | null;
        }>();

      for (const p of pages.results || []) {
        await c.env.DB
          .prepare(
            `INSERT INTO bates_history
              (id, document_id, page_number, source,
               previous_bates_number, previous_bates_seq,
               new_bates_number, new_bates_seq, notes)
             VALUES (?, ?, ?, 'manual', ?, ?, NULL, NULL,
               'Bates range toggled off')`
          )
          .bind(
            generateId(),
            docId,
            p.page_number,
            p.bates_number,
            p.bates_seq
          )
          .run();
      }

      await c.env.DB
        .prepare(
          `UPDATE pages
           SET bates_number = NULL,
               bates_prefix = NULL,
               bates_seq = NULL,
               has_bates_number = 0,
               bates_flagged = 0,
               pipeline_stage = 'validated',
               updated_at = datetime('now')
           WHERE document_id = ?`
        )
        .bind(docId)
        .run();

      await c.env.DB
        .prepare(
          `UPDATE documents
           SET has_bates_range = 0,
               pipeline_stage = 'ready',
               status = 'completed',
               error_message = NULL,
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(docId)
        .run();

      // Always re-classify on toggle — the doc type may
      // change now that we know it's non-Bates (e.g.
      // "Bates Index" → "Production Letter"). Also queue
      // summary if missing.
      await c.env.TIMELINE_QUEUE.send({
        type: "classify_document",
        documentId: docId,
        force: true,
      });
      if (!doc.summary) {
        await c.env.TIMELINE_QUEUE.send({
          type: "summary",
          documentId: docId,
        });
      }

      logger.info(
        `[api] Bates range OFF: ${doc.filename} (${(pages.results || []).length} pages cleared)`
      );
    }

    return c.json({
      ok: true,
      filename: doc.filename,
      hasBatesRange: enabled,
    });
  }
);

// ── Timeline progress ────────────────────────────────

api.get(
  "/cases/:caseId/timeline-progress",
  async (c) => {
    const caseId = c.req.param("caseId");

    const pending = await c.env.DB
      .prepare(
        `SELECT COUNT(*) as cnt FROM job_queue
         WHERE payload LIKE '%"type":"case_timeline"%'
           AND payload LIKE ?
           AND status IN ('pending', 'processing')`
      )
      .bind(`%${caseId}%`)
      .first<{ cnt: number }>();

    const totalDocs = await c.env.DB
      .prepare(
        `SELECT COUNT(*) as cnt FROM documents
         WHERE case_id = ? AND status = 'completed'`
      )
      .bind(caseId)
      .first<{ cnt: number }>();

    const inFlight = pending?.cnt || 0;
    const total = totalDocs?.cnt || 0;
    const generating = inFlight > 0;
    const docsProcessed = Math.max(0, total - inFlight);

    // Count events from the latest in-progress version
    const latestVersion = await c.env.DB
      .prepare(
        `SELECT version, COUNT(*) as cnt
         FROM case_timeline
         WHERE case_id = ?
         GROUP BY version
         ORDER BY version DESC LIMIT 1`
      )
      .bind(caseId)
      .first<{ version: string; cnt: number }>();

    return c.json({
      generating,
      docsTotal: total,
      docsProcessed,
      docsRemaining: inFlight,
      eventsGenerated: latestVersion?.cnt || 0,
      latestVersion: latestVersion?.version || null,
    });
  }
);

// ── Individual deduplication ──────────────────────────

api.post(
  "/cases/:id/dedup-individuals",
  async (c) => {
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
      return c.json(
        { error: "No timeline exists" },
        400
      );
    }

    // Collect unique individual names
    const events = await c.env.DB
      .prepare(
        `SELECT individuals FROM case_timeline
         WHERE case_id = ? AND version = ?
           AND individuals IS NOT NULL
           AND individuals != ''`
      )
      .bind(caseId, latest.version)
      .all<{ individuals: string }>();

    const nameSet = new Set<string>();
    for (const ev of events.results || []) {
      for (const raw of ev.individuals
        .split(";")
        .map((s: string) => s.trim())
        .filter((s: string) => s.length > 0)) {
        // Strip role parenthetical for the name list
        const m = raw.match(/^(.+?)\s*\([^)]+\)\s*$/);
        const name = m ? m[1].trim() : raw.trim();
        if (name && name !== "?") nameSet.add(name);
      }
    }

    const names = Array.from(nameSet);
    if (names.length < 2) {
      return c.json({
        groups: [],
        cached: false,
      });
    }

    const claude = new ClaudeService(c.env);
    const groups =
      await claude.deduplicateIndividuals(names);

    // Cache in settings table
    const key = `individual_dedup_${caseId}_${latest.version}`;
    await c.env.DB
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES (?, ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE
         SET value = excluded.value,
             updated_at = datetime('now')`
      )
      .bind(key, JSON.stringify(groups))
      .run();

    logger.info(
      `[api] Individual dedup: ${names.length} names → ${groups.length} groups for case ${caseId}`
    );
    return c.json({
      groups,
      namesAnalyzed: names.length,
      cached: true,
    });
  }
);

api.get(
  "/cases/:id/individual-groups",
  async (c) => {
    const caseId = c.req.param("id");
    const latest = await c.env.DB
      .prepare(
        `SELECT version FROM case_timeline
         WHERE case_id = ?
         ORDER BY version DESC LIMIT 1`
      )
      .bind(caseId)
      .first<{ version: string }>();

    if (!latest) return c.json({ groups: [] });

    const key = `individual_dedup_${caseId}_${latest.version}`;
    const row = await c.env.DB
      .prepare(
        "SELECT value FROM settings WHERE key = ?"
      )
      .bind(key)
      .first<{ value: string }>();

    if (!row) return c.json({ groups: [], cached: false });
    return c.json({
      groups: JSON.parse(row.value),
      cached: true,
    });
  }
);

// ── Pipeline Status ───────────────────────────────────

api.get("/cases/:caseId/pipeline", async (c) => {
  const caseId = c.req.param("caseId");

  const docStages = await c.env.DB
    .prepare(
      `SELECT pipeline_stage, COUNT(*) as doc_count,
              COALESCE(SUM(page_count), 0) as page_count
       FROM documents WHERE case_id = ?
       GROUP BY pipeline_stage`
    )
    .bind(caseId)
    .all<{
      pipeline_stage: string;
      doc_count: number;
      page_count: number;
    }>();

  const pageStages = await c.env.DB
    .prepare(
      `SELECT p.pipeline_stage, COUNT(*) as page_count,
              SUM(CASE WHEN p.is_canonical = 1 THEN 1 ELSE 0 END) as canonical_count,
              ROUND(CAST(AVG(p.ocr_confidence) AS NUMERIC), 2) as avg_ocr_confidence
       FROM pages p
       JOIN documents d ON p.document_id = d.id
       WHERE d.case_id = ?
       GROUP BY p.pipeline_stage`
    )
    .bind(caseId)
    .all<{
      pipeline_stage: string;
      page_count: number;
      canonical_count: number;
      avg_ocr_confidence: number | null;
    }>();

  const caseRow = await c.env.DB
    .prepare(
      "SELECT bates_validation_status FROM cases WHERE id = ?"
    )
    .bind(caseId)
    .first<{ bates_validation_status: string | null }>();

  return c.json({
    documents: docStages.results || [],
    pages: pageStages.results || [],
    batesValidation: caseRow?.bates_validation_status || "pending",
  });
});

// ── Documents ─────────────────────────────────────────

api.get("/cases/:caseId/documents", async (c) => {
  const docs = await c.env.DB
    .prepare(
      `SELECT d.*,
         (SELECT COUNT(*) FROM pages WHERE document_id = d.id) as total_pages,
         (SELECT COUNT(*) FROM pages WHERE document_id = d.id AND status = 'completed') as completed_pages,
         (SELECT COUNT(*) FROM pages WHERE document_id = d.id AND bates_flagged = 1) as flagged_pages
       FROM documents d
       WHERE d.case_id = ?
       ORDER BY d.filename`
    )
    .bind(c.req.param("caseId"))
    .all();
  return c.json(docs.results);
});

api.get("/documents/:id", async (c) => {
  const doc = await c.env.DB
    .prepare("SELECT * FROM documents WHERE id = ?")
    .bind(c.req.param("id"))
    .first<DocumentRow>();

  if (!doc) return c.json({ error: "Not found" }, 404);
  return c.json(doc);
});

// Delete a document and all associated data.
// Pages and timeline_events cascade via FK. Also removes
// pending queue jobs referencing this document so they
// don't fail with "not found" after deletion.
api.delete("/documents/:id", async (c) => {
  const docId = c.req.param("id");
  const doc = await c.env.DB
    .prepare(
      "SELECT id, filename FROM documents WHERE id = ?"
    )
    .bind(docId)
    .first<{ id: string; filename: string }>();

  if (!doc) return c.json({ error: "Not found" }, 404);

  await c.env.DB
    .prepare(
      `DELETE FROM job_queue
       WHERE status IN ('pending','processing')
         AND payload LIKE ?`
    )
    .bind(`%${docId}%`)
    .run();

  await c.env.DB
    .prepare("DELETE FROM documents WHERE id = ?")
    .bind(docId)
    .run();

  logger.info(
    `[api] Ignored document ${docId} (${doc.filename})`
  );
  return c.json({ ok: true });
});

// Bates history for a document — all changes to every
// page's Bates value, chronological.
api.get(
  "/documents/:id/bates-history",
  async (c) => {
    const docId = c.req.param("id");
    const hist = await c.env.DB
      .prepare(
        `SELECT page_number, source,
                previous_bates_number, previous_bates_seq,
                new_bates_number, new_bates_seq,
                confidence, model, notes, created_at
         FROM bates_history
         WHERE document_id = ?
         ORDER BY page_number ASC, created_at ASC`
      )
      .bind(docId)
      .all();
    return c.json(hist.results || []);
  }
);

// Reprocess every document in a case — full pipeline reset.
// WARNING: This wipes ALL OCR text and re-runs from scratch.
// Large files take HOURS to re-OCR — the document is
// unavailable the entire time. Do NOT use for Bates-only
// fixes; use doc_bates_validate with revalidate=true.
api.post("/cases/:id/reprocess-all", async (c) => {
  const caseId = c.req.param("id");
  const docs = await c.env.DB
    .prepare(
      "SELECT id FROM documents WHERE case_id = ?"
    )
    .bind(caseId)
    .all<{ id: string }>();

  const docIds = docs.results || [];
  for (const doc of docIds) {
    await c.env.DB.batch([
      c.env.DB
        .prepare(
          `UPDATE documents
           SET status = 'queued',
               pipeline_stage = 'pending',
               error_message = NULL,
               summary = NULL,
               validation_notes = NULL,
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(doc.id),
      c.env.DB
        .prepare(
          `UPDATE pages
           SET status = 'pending',
               pipeline_stage = 'pending',
               error_message = NULL,
               extracted_text = NULL,
               bates_number = NULL,
               bates_seq = NULL,
               bates_prefix = NULL,
               has_bates_number = 0,
               bates_flagged = 0,
               bates_confidence = NULL,
               ocr_confidence = NULL,
               ocr_model = NULL,
               is_canonical = 0,
               canonical_reason = NULL,
               updated_at = datetime('now')
           WHERE document_id = ?`
        )
        .bind(doc.id),
      c.env.DB
        .prepare(
          "DELETE FROM timeline_events WHERE document_id = ?"
        )
        .bind(doc.id),
    ]);

    await c.env.DOCUMENT_QUEUE.send({
      type: "document",
      documentId: doc.id,
      force: true,
    } satisfies DocumentMessage);
  }

  logger.info(
    `[api] Reprocess-all: ${docIds.length} documents queued for case ${caseId}`
  );
  return c.json({
    queued: docIds.length,
    caseId,
  });
});

// WARNING: Full reprocess wipes ALL page data (OCR text, Bates,
// confidence) and re-runs the entire pipeline from scratch.
// Large files take HOURS — the document is unavailable the
// entire time. For Bates-only fixes, queue doc_bates_validate.
api.post("/documents/:id/reprocess", async (c) => {
  const docId = c.req.param("id");
  const doc = await c.env.DB
    .prepare("SELECT id FROM documents WHERE id = ?")
    .bind(docId)
    .first();

  if (!doc) return c.json({ error: "Not found" }, 404);

  // Reset document and pages — pipeline_stage must go
  // back to 'pending' so downstream stage gates don't
  // skip work based on the previous run's state.
  await c.env.DB.batch([
    c.env.DB
      .prepare(
        `UPDATE documents
         SET status = 'queued',
             pipeline_stage = 'pending',
             error_message = NULL,
             summary = NULL,
             validation_notes = NULL,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(docId),
    c.env.DB
      .prepare(
        `UPDATE pages
         SET status = 'pending',
             pipeline_stage = 'pending',
             error_message = NULL,
             extracted_text = NULL,
             bates_number = NULL,
             bates_seq = NULL,
             bates_prefix = NULL,
             has_bates_number = 0,
             bates_flagged = 0,
             bates_confidence = NULL,
             ocr_confidence = NULL,
             ocr_model = NULL,
             is_canonical = 0,
             canonical_reason = NULL,
             updated_at = datetime('now')
         WHERE document_id = ?`
      )
      .bind(docId),
    c.env.DB
      .prepare(
        "DELETE FROM timeline_events WHERE document_id = ?"
      )
      .bind(docId),
  ]);

  await c.env.DOCUMENT_QUEUE.send({
    type: "document",
    documentId: docId,
    force: true,
  } satisfies DocumentMessage);

  logger.info(`[api] Reprocess queued for document ${docId}`);
  return c.json({ queued: true, documentId: docId });
});

// Re-OCR specific pages of a document without wiping the
// rest. Use this when only a handful of pages need
// redoing — full /reprocess nukes all pages' text and Bates.
// Pages are reset to pending, extracted_text and
// bates_number cleared, and a per-page OCR job queued.
api.post("/documents/:id/reprocess-pages", async (c) => {
  const docId = c.req.param("id");
  const pagesParam = c.req.query("pages") || "";
  const pageNumbers = pagesParam
    .split(",")
    .map((s) => parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n) && n > 0);

  if (pageNumbers.length === 0) {
    return c.json(
      {
        error:
          "Provide ?pages=1,2,3 with one or more page numbers",
      },
      400
    );
  }

  const doc = await c.env.DB
    .prepare(
      "SELECT id, case_id FROM documents WHERE id = ?"
    )
    .bind(docId)
    .first<{ id: string; case_id: string }>();
  if (!doc) return c.json({ error: "Not found" }, 404);

  // Detect the case's Bates format so the OCR prompt has
  // the same context a full reprocess would give it.
  const caseFiles = await c.env.DB
    .prepare(
      "SELECT filename FROM documents WHERE case_id = ?"
    )
    .bind(doc.case_id)
    .all<{ filename: string }>();
  const batesDesc =
    detectBatesFormat(
      (caseFiles.results || []).map((f) => f.filename)
    )?.description;

  // Reset the target pages only, then enqueue one OCR job
  // per page.
  const placeholders = pageNumbers
    .map(() => "?")
    .join(",");
  await c.env.DB
    .prepare(
      `UPDATE pages
         SET extracted_text = NULL,
             bates_number = NULL,
             bates_seq = NULL,
             bates_prefix = NULL,
             has_bates_number = 0,
             bates_flagged = 0,
             bates_confidence = NULL,
             ocr_confidence = NULL,
             pipeline_stage = 'pending',
             status = 'pending',
             error_message = NULL,
             updated_at = datetime('now')
       WHERE document_id = ?
         AND page_number IN (${placeholders})`
    )
    .bind(docId, ...pageNumbers)
    .run();

  for (const pn of pageNumbers) {
    await c.env.PAGE_QUEUE.send({
      type: "ocr",
      documentId: docId,
      startPage: pn,
      endPage: pn,
      batesFormatDescription: batesDesc,
      force: true,
    } satisfies OcrMessage);
  }

  logger.info(
    `[api] Reprocess queued for ${pageNumbers.length} page(s) of ${docId}: ${pageNumbers.join(",")}`
  );
  return c.json({
    queued: true,
    documentId: docId,
    pages: pageNumbers,
  });
});

// Case-wide convenience: find every page whose
// extracted_text is empty/null and re-OCR it in place.
// Does NOT wipe pages that already have text. Returns the
// set of pages it queued, grouped by document.
api.post("/cases/:id/reprocess-empty-pages", async (c) => {
  const caseId = c.req.param("id");

  const empty = await c.env.DB
    .prepare(
      `SELECT p.document_id, p.page_number, d.filename
         FROM pages p
         JOIN documents d ON d.id = p.document_id
        WHERE d.case_id = ?
          AND (p.extracted_text IS NULL
               OR LENGTH(TRIM(p.extracted_text)) = 0)
        ORDER BY d.filename, p.page_number`
    )
    .bind(caseId)
    .all<{
      document_id: string;
      page_number: number;
      filename: string;
    }>();

  const rows = empty.results || [];
  if (rows.length === 0) {
    return c.json({ queued: 0, docs: [] });
  }

  // Shared format profile for this case
  const caseFiles = await c.env.DB
    .prepare(
      "SELECT filename FROM documents WHERE case_id = ?"
    )
    .bind(caseId)
    .all<{ filename: string }>();
  const batesDesc =
    detectBatesFormat(
      (caseFiles.results || []).map((f) => f.filename)
    )?.description;

  // Group by document so we can reset their pages in one
  // UPDATE each.
  const byDoc = new Map<
    string,
    { filename: string; pages: number[] }
  >();
  for (const r of rows) {
    const entry = byDoc.get(r.document_id) || {
      filename: r.filename,
      pages: [],
    };
    entry.pages.push(r.page_number);
    byDoc.set(r.document_id, entry);
  }

  const report: Array<{
    documentId: string;
    filename: string;
    pages: number[];
  }> = [];

  for (const [docId, entry] of byDoc) {
    const placeholders = entry.pages
      .map(() => "?")
      .join(",");
    await c.env.DB
      .prepare(
        `UPDATE pages
           SET extracted_text = NULL,
               bates_number = NULL,
               bates_seq = NULL,
               bates_prefix = NULL,
               has_bates_number = 0,
               bates_flagged = 0,
               bates_confidence = NULL,
               ocr_confidence = NULL,
               pipeline_stage = 'pending',
               status = 'pending',
               error_message = NULL,
               updated_at = datetime('now')
         WHERE document_id = ?
           AND page_number IN (${placeholders})`
      )
      .bind(docId, ...entry.pages)
      .run();

    for (const pn of entry.pages) {
      await c.env.PAGE_QUEUE.send({
        type: "ocr",
        documentId: docId,
        startPage: pn,
        endPage: pn,
        batesFormatDescription: batesDesc,
        force: true,
      } satisfies OcrMessage);
    }

    report.push({
      documentId: docId,
      filename: entry.filename,
      pages: entry.pages,
    });
  }

  logger.info(
    `[api] Case ${caseId}: queued ${rows.length} empty-page OCR jobs across ${byDoc.size} doc(s)`
  );
  return c.json({ queued: rows.length, docs: report });
});

// ── Pages ─────────────────────────────────────────────

api.get("/documents/:docId/pages", async (c) => {
  const pages = await c.env.DB
    .prepare(
      `SELECT * FROM pages
       WHERE document_id = ?
       ORDER BY page_number`
    )
    .bind(c.req.param("docId"))
    .all<PageRow>();
  return c.json(pages.results);
});

api.get("/pages/:id", async (c) => {
  const page = await c.env.DB
    .prepare("SELECT * FROM pages WHERE id = ?")
    .bind(c.req.param("id"))
    .first<PageRow>();

  if (!page) return c.json({ error: "Not found" }, 404);
  return c.json(page);
});

// Edit a single page's Bates number
api.put(
  "/documents/:docId/pages/:pageNum/bates",
  async (c) => {
    const docId = c.req.param("docId");
    const pageNum = parseInt(
      c.req.param("pageNum"), 10
    );
    const body = await c.req.json<{
      batesNumber: string | null;
    }>();

    const page = await c.env.DB
      .prepare(
        `SELECT id, bates_number, bates_seq,
                bates_prefix
         FROM pages
         WHERE document_id = ? AND page_number = ?`
      )
      .bind(docId, pageNum)
      .first<{
        id: string;
        bates_number: string | null;
        bates_seq: number | null;
        bates_prefix: string | null;
      }>();

    if (!page) {
      return c.json({ error: "Page not found" }, 404);
    }

    const raw = (body.batesNumber || "").trim();
    let newNumber: string | null = null;
    let newSeq: number | null = null;
    let newPrefix: string | null = null;

    if (raw) {
      const parsed = parseBates(raw);
      if (parsed) {
        newNumber = parsed.number;
        newSeq = parsed.seq;
        newPrefix = parsed.prefix || null;
      } else {
        return c.json(
          { error: "Invalid Bates format" },
          400
        );
      }
    }

    await c.env.DB
      .prepare(
        `UPDATE pages
         SET bates_number = ?,
             bates_seq = ?,
             bates_prefix = ?,
             has_bates_number = ?,
             bates_flagged = 0,
             updated_at = datetime('now')
         WHERE document_id = ? AND page_number = ?`
      )
      .bind(
        newNumber,
        newSeq,
        newPrefix,
        newNumber ? 1 : 0,
        docId,
        pageNum
      )
      .run();

    await recordBatesChange(c.env.DB, {
      documentId: docId,
      pageNumber: pageNum,
      source: "manual",
      previousBatesNumber: page.bates_number,
      previousBatesSeq: page.bates_seq,
      newBatesNumber: newNumber,
      newBatesSeq: newSeq,
      notes: "Manual override via UI.",
    });

    // Re-trigger validation so the document can
    // advance from error/bates_failed after manual fixes.
    await c.env.PAGE_QUEUE.send({
      type: "doc_bates_validate",
      documentId: docId,
      revalidate: true,
      force: true,
    } satisfies DocBatesValidateMessage);

    logger.info(
      `[api] Manual Bates override: doc ${docId} p${pageNum}: ${page.bates_number || "null"} → ${newNumber || "null"} (revalidation queued)`
    );

    return c.json({
      ok: true,
      batesNumber: newNumber,
      batesPrefix: newPrefix,
      batesSeq: newSeq,
    });
  }
);

// Get flagged pages (missing Bates numbers) across a case
api.get("/cases/:caseId/flagged-pages", async (c) => {
  const pages = await c.env.DB
    .prepare(
      `SELECT p.*, d.filename
       FROM pages p
       JOIN documents d ON p.document_id = d.id
       WHERE d.case_id = ? AND p.bates_flagged = 1
       ORDER BY d.filename, p.page_number`
    )
    .bind(c.req.param("caseId"))
    .all();
  return c.json(pages.results);
});

// ── Search ────────────────────────────────────────────

api.get("/cases/:caseId/search", async (c) => {
  const q = (c.req.query("q") || "").trim();
  if (!q) return c.json({ error: "Query required" }, 400);

  const limit = Math.min(
    parseInt(c.req.query("limit") || "100", 10),
    500
  );
  const qLike = `%${q}%`;

  // Page hits — join documents for filename + document_type.
  // Returns a short snippet around the first match instead
  // of full page text so 100+ results stay under a few KB.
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
    .bind(c.req.param("caseId"), qLike, limit)
    .all<{
      document_id: string;
      page_number: number;
      bates_number: string | null;
      bates_prefix: string | null;
      extracted_text: string | null;
      filename: string;
      document_type: string | null;
    }>();

  const WINDOW = 120;
  const hits = (pages.results || []).map((p) => {
    const text = p.extracted_text || "";
    const lower = text.toLowerCase();
    const idx = lower.indexOf(q.toLowerCase());
    let before = "";
    let match = q;
    let after = "";
    if (idx >= 0) {
      const start = Math.max(0, idx - WINDOW);
      const end = Math.min(
        text.length,
        idx + q.length + WINDOW
      );
      before =
        (start > 0 ? "…" : "") + text.slice(start, idx);
      match = text.slice(idx, idx + q.length);
      after =
        text.slice(idx + q.length, end) +
        (end < text.length ? "…" : "");
    } else {
      // Shouldn't happen (SQL matched), but be safe.
      before = text.slice(0, WINDOW);
    }
    return {
      documentId: p.document_id,
      filename: p.filename,
      documentType: p.document_type,
      pageNumber: p.page_number,
      batesNumber: formatBates(
        p.bates_prefix, p.bates_number
      ) || p.bates_number,
      before,
      match,
      after,
    };
  });

  return c.json({
    query: q,
    total: hits.length,
    hits,
  });
});

// ── Bates Lookup ──────────────────────────────────────

api.get("/cases/:caseId/bates/:batesNum", async (c) => {
  const batesNum = c.req.param("batesNum");

  // Try to parse as prefix + number (e.g., "D 931" or "D931")
  const match = batesNum.match(/^([A-Za-z]+)\s*(\d+)$/);
  if (match) {
    const prefix = match[1].toUpperCase();
    const seq = parseInt(match[2], 10);

    const page = await c.env.DB
      .prepare(
        `SELECT p.*, d.filename
         FROM pages p
         JOIN documents d ON p.document_id = d.id
         WHERE d.case_id = ?
           AND p.bates_prefix = ?
           AND p.bates_seq = ?`
      )
      .bind(c.req.param("caseId"), prefix, seq)
      .first();

    if (page) return c.json(page);
  }

  // Fallback: search by bates_number text
  const page = await c.env.DB
    .prepare(
      `SELECT p.*, d.filename
       FROM pages p
       JOIN documents d ON p.document_id = d.id
       WHERE d.case_id = ? AND p.bates_number LIKE ?`
    )
    .bind(c.req.param("caseId"), `%${batesNum}%`)
    .first();

  if (!page) return c.json({ error: "Not found" }, 404);
  return c.json(page);
});

// ── PDF Viewer ───────────────────────────────────────

api.get("/documents/:docId/pdf", async (c) => {
  const docId = c.req.param("docId");

  const doc = await c.env.DB
    .prepare(
      "SELECT id, case_id, filename, mime_type, google_drive_file_id FROM documents WHERE id = ?"
    )
    .bind(docId)
    .first<{
      id: string;
      case_id: string;
      filename: string;
      mime_type: string | null;
      google_drive_file_id: string;
    }>();

  if (!doc) return c.json({ error: "Not found" }, 404);

  // Text documents have no PDF to stream — their content is
  // the page text in the DB. Redirect to the text viewer so
  // every caller (drawer iframe, pop-out, direct link) works
  // without knowing the doc type up front.
  if (doc.mime_type === "text/plain") {
    return c.redirect(
      `/api/documents/${docId}/text`,
      302
    );
  }

  let source = "cache";
  const cached = await getPdfPath(docId);
  let pdfPath: string;

  if (cached) {
    pdfPath = cached;
  } else {
    source = "downloaded";
    const drive = new GoogleDriveService(c.env);
    pdfPath = await ensurePdfOnDisk(
      docId,
      () => drive.downloadFile(doc.google_drive_file_id)
    );
  }

  // Stream with Range support
  const { stat, createReadStream } = await import("node:fs").then(
    (fs) => ({
      stat: fs.promises.stat,
      createReadStream: fs.createReadStream,
    })
  );
  const fileStat = await stat(pdfPath);
  const total = fileStat.size;

  const rangeHeader = c.req.header("Range");
  const safeFilename = doc.filename
    .replace(/[^\w\s.\-()]/g, "_")
    .replace(/\s+/g, " ");

  const headers: Record<string, string> = {
    "Content-Type": "application/pdf",
    "Content-Disposition":
      `inline; filename="${safeFilename}"`,
    "Accept-Ranges": "bytes",
    "X-PDF-Source": source,
    "Cache-Control": "private, max-age=3600",
  };

  if (rangeHeader) {
    const match = rangeHeader.match(
      /bytes=(\d*)-(\d*)/
    );
    if (match) {
      const start = match[1]
        ? parseInt(match[1], 10)
        : total - parseInt(match[2], 10);
      const end = match[2]
        ? parseInt(match[2], 10)
        : total - 1;
      const chunkSize = end - start + 1;

      headers["Content-Range"] =
        `bytes ${start}-${end}/${total}`;
      headers["Content-Length"] = String(chunkSize);

      const stream = createReadStream(pdfPath, {
        start,
        end,
      });
      return new Response(
        stream as unknown as ReadableStream,
        { status: 206, headers }
      );
    }
  }

  headers["Content-Length"] = String(total);
  const stream = createReadStream(pdfPath);
  return new Response(
    stream as unknown as ReadableStream,
    { status: 200, headers }
  );
});

// Text-document viewer. Plain-text docs aren't rendered by
// the PDF viewer, so serve their stored page text as a clean,
// readable HTML page that loads in the same drawer iframe.
api.get("/documents/:docId/text", async (c) => {
  const docId = c.req.param("docId");

  const doc = await c.env.DB
    .prepare(
      "SELECT id, filename, mime_type FROM documents WHERE id = ?"
    )
    .bind(docId)
    .first<{
      id: string;
      filename: string;
      mime_type: string | null;
    }>();

  if (!doc) return c.json({ error: "Not found" }, 404);

  // Text docs are single-page; the body is the page text.
  const page = await c.env.DB
    .prepare(
      `SELECT extracted_text FROM pages
       WHERE document_id = ? ORDER BY page_number LIMIT 1`
    )
    .bind(docId)
    .first<{ extracted_text: string | null }>();

  const esc = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

  const body = page?.extracted_text || "(no text content)";
  const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${esc(doc.filename)}</title>
  <style>
    body {
      margin: 0;
      background: #f6f7f9;
      font: 14px/1.6 ui-monospace, SFMono-Regular, Menlo,
        Consolas, monospace;
      color: #1a1a1a;
    }
    .doc {
      max-width: 820px;
      margin: 1.25rem auto;
      padding: 2rem 2.25rem;
      background: #fff;
      border: 1px solid #e3e6ea;
      border-radius: 6px;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
    }
    h1 {
      font: 600 0.8rem/1.4 system-ui, sans-serif;
      color: #667;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin: 0 0 1rem;
      padding-bottom: 0.6rem;
      border-bottom: 1px solid #eef0f2;
      word-break: break-all;
    }
    pre {
      white-space: pre-wrap;
      word-wrap: break-word;
      margin: 0;
      font: inherit;
    }
  </style>
</head>
<body>
  <div class="doc">
    <h1>${esc(doc.filename)}</h1>
    <pre>${esc(body)}</pre>
  </div>
</body>
</html>`;

  return c.html(html, 200, {
    "Cache-Control": "private, max-age=3600",
  });
});

// ── Bates Resolver ───────────────────────────────────

api.get("/bates/resolve", async (c) => {
  const ref = (c.req.query("ref") || "").trim();
  const caseId = c.req.query("case") || "";
  const docId = c.req.query("docId") || "";

  if (!ref) {
    return c.json(
      { error: "ref parameter required" },
      400
    );
  }
  if (!caseId) {
    return c.json(
      { error: "case parameter required" },
      400
    );
  }

  // Check for filename+page format: "Something p.N"
  const filePageMatch = ref.match(
    /^(.+?)\s+p\.(\d+)$/
  );
  if (filePageMatch) {
    const filename = filePageMatch[1].trim() + ".pdf";
    const pageNum = parseInt(filePageMatch[2], 10);

    const doc = await c.env.DB
      .prepare(
        `SELECT id FROM documents
         WHERE case_id = ? AND filename = ?`
      )
      .bind(caseId, filename)
      .first<{ id: string }>();

    if (doc) {
      return c.json({
        documentId: doc.id,
        pageNumber: pageNum,
        batesNumber: null,
        batesPrefix: null,
      });
    }
  }

  // Normalize: take first ref if semicolon-separated
  // or range, then extract digits
  const firstRef = ref.split(/[;]/)
    [0].split(/\s*[-–]\s*\d/)[0].trim();

  // Extract prefix and digits
  const prefixMatch = firstRef.match(
    /^([A-Za-z][A-Za-z._\s]*?)\s*(\d+)\s*$/
  );
  let prefix: string | null = null;
  let digits: string;

  if (prefixMatch) {
    prefix = prefixMatch[1].trim();
    digits = prefixMatch[2].padStart(6, "0");
  } else {
    // Bare digits
    const digitsOnly = firstRef.replace(/\D/g, "");
    if (!digitsOnly) {
      return c.json(
        { error: "No digits found in ref" },
        400
      );
    }
    digits = digitsOnly.padStart(6, "0");
  }

  const seq = parseInt(digits, 10);

  // Try prefix + seq lookup (most specific)
  if (prefix) {
    const scopeSql = docId
      ? `AND p.document_id = ?`
      : `AND d.case_id = ?`;
    const scopeVal = docId || caseId;

    const page = await c.env.DB
      .prepare(
        `SELECT p.document_id, p.page_number,
                p.bates_number, p.bates_prefix
         FROM pages p
         JOIN documents d ON p.document_id = d.id
         WHERE p.bates_prefix = ?
           AND p.bates_seq = ?
           ${scopeSql}
         ORDER BY p.is_canonical DESC
         LIMIT 1`
      )
      .bind(prefix, seq, scopeVal)
      .first<{
        document_id: string;
        page_number: number;
        bates_number: string;
        bates_prefix: string | null;
      }>();

    if (page) {
      return c.json({
        documentId: page.document_id,
        pageNumber: page.page_number,
        batesNumber: page.bates_number,
        batesPrefix: page.bates_prefix,
      });
    }
  }

  // Fallback: lookup by bates_number (digits only)
  const scopeSql2 = docId
    ? `AND p.document_id = ?`
    : `AND d.case_id = ?`;
  const scopeVal2 = docId || caseId;

  const page = await c.env.DB
    .prepare(
      `SELECT p.document_id, p.page_number,
              p.bates_number, p.bates_prefix
       FROM pages p
       JOIN documents d ON p.document_id = d.id
       WHERE p.bates_number = ?
         ${scopeSql2}
       ORDER BY p.is_canonical DESC
       LIMIT 1`
    )
    .bind(digits, scopeVal2)
    .first<{
      document_id: string;
      page_number: number;
      bates_number: string;
      bates_prefix: string | null;
    }>();

  if (!page) {
    return c.json({ error: "not_found" }, 404);
  }

  return c.json({
    documentId: page.document_id,
    pageNumber: page.page_number,
    batesNumber: page.bates_number,
    batesPrefix: page.bates_prefix,
  });
});

// Convenience 302 for external sharing
api.get("/go/bates", async (c) => {
  const ref = c.req.query("ref") || "";
  const caseId = c.req.query("case") || "";
  if (!ref || !caseId) {
    return c.text("ref and case params required", 400);
  }

  // Reuse resolver logic via internal fetch
  const url = new URL(c.req.url);
  url.pathname = "/api/bates/resolve";
  const resolveResp = await api.request(
    `/bates/resolve?ref=${encodeURIComponent(ref)}&case=${encodeURIComponent(caseId)}`,
    c.req.raw
  );

  if (!resolveResp.ok) {
    return c.text("Bates not found", 404);
  }

  const data = await resolveResp.json() as {
    documentId: string;
    pageNumber: number;
  };
  return c.redirect(
    `/api/documents/${data.documentId}/pdf#page=${data.pageNumber}`
  );
});

// ── Settings ──────────────────────────────────────────

api.get("/settings", async (c) => {
  const settings = await c.env.DB
    .prepare("SELECT key, value FROM settings")
    .all<{ key: string; value: string }>();

  const result: Record<string, string> = {};
  for (const row of settings.results || []) {
    // Don't expose tokens directly
    if (row.key === "google_refresh_token") {
      result[row.key] = "***configured***";
    } else {
      result[row.key] = row.value;
    }
  }
  return c.json(result);
});

api.put("/settings/:key", async (c) => {
  const key = c.req.param("key");
  const body = await c.req.json<{ value: string }>();

  await c.env.DB
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE
       SET value = excluded.value,
           updated_at = datetime('now')`
    )
    .bind(key, body.value)
    .run();

  return c.json({ ok: true });
});

api.delete("/settings/:key", async (c) => {
  const key = c.req.param("key");
  await c.env.DB
    .prepare("DELETE FROM settings WHERE key = ?")
    .bind(key)
    .run();
  logger.info(`[api] Setting deleted: ${key}`);
  return c.json({ ok: true });
});

// ── Queue concurrency (runtime-tunable, no redeploy) ──
// The job processor re-reads `job_concurrency` from settings
// every ~5s, so a change here takes effect within seconds and
// persists across restarts. Unset → the env/boot default.

const CONCURRENCY_MAX = 200;

api.get("/queue/concurrency", async (c) => {
  const row = await c.env.DB
    .prepare(
      "SELECT value FROM settings WHERE key = 'job_concurrency'"
    )
    .first<{ value: string }>();
  const envDefault = parseInt(
    process.env.JOB_CONCURRENCY || "50",
    10
  );
  const value = row?.value
    ? parseInt(row.value, 10)
    : envDefault;
  return c.json({
    value,
    default: envDefault,
    max: CONCURRENCY_MAX,
    source: row?.value ? "setting" : "default",
  });
});

api.post("/queue/concurrency", async (c) => {
  const body = await c.req
    .json<{ value: number }>()
    .catch(() => ({ value: NaN }));
  const n = Math.floor(Number(body.value));
  if (!Number.isFinite(n) || n < 1 || n > CONCURRENCY_MAX) {
    return c.json(
      {
        error: `value must be an integer 1–${CONCURRENCY_MAX}`,
      },
      400
    );
  }
  await c.env.DB
    .prepare(
      `INSERT INTO settings (key, value, updated_at)
       VALUES ('job_concurrency', ?, datetime('now'))
       ON CONFLICT(key) DO UPDATE
       SET value = excluded.value,
           updated_at = datetime('now')`
    )
    .bind(String(n))
    .run();
  logger.info(`[api] job_concurrency set to ${n}`);
  return c.json({
    value: n,
    note: "takes effect within ~5s",
  });
});

// ── Stats ─────────────────────────────────────────────

api.get("/cases/:caseId/stats", async (c) => {
  const caseId = c.req.param("caseId");

  const docs = await c.env.DB
    .prepare(
      `SELECT
         COUNT(*) as total_documents,
         COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) as completed_documents,
         COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) as processing_documents,
         COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) as error_documents,
         COALESCE(SUM(CASE WHEN status = 'pending' OR status = 'queued' THEN 1 ELSE 0 END), 0) as pending_documents,
         COALESCE(SUM(page_count), 0) as total_pages
       FROM documents WHERE case_id = ?`
    )
    .bind(caseId)
    .first();

  const flagged = await c.env.DB
    .prepare(
      `SELECT COUNT(*) as flagged_pages
       FROM pages p
       JOIN documents d ON p.document_id = d.id
       WHERE d.case_id = ? AND p.bates_flagged = 1`
    )
    .bind(caseId)
    .first<{ flagged_pages: number }>();

  const events = await c.env.DB
    .prepare(
      "SELECT COUNT(*) as total_events FROM timeline_events WHERE case_id = ?"
    )
    .bind(caseId)
    .first<{ total_events: number }>();

  return c.json({
    ...docs,
    flagged_pages: flagged?.flagged_pages || 0,
    total_events: events?.total_events || 0,
  });
});

// ── Live progress (polled by UI) ──────────────────────

api.get("/cases/:caseId/live", async (c) => {
  const caseId = c.req.param("caseId");

  const stats = await c.env.DB
    .prepare(
      `SELECT
         COUNT(*) as total_documents,
         COALESCE(SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END), 0) as completed_documents,
         COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) as processing_documents,
         COALESCE(SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END), 0) as error_documents,
         COALESCE(SUM(page_count), 0) as total_pages
       FROM documents WHERE case_id = ?`
    )
    .bind(caseId)
    .first();

  const pageStats = await c.env.DB
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN p.status = 'completed' THEN 1 ELSE 0 END), 0) as completed_pages,
         COALESCE(SUM(CASE WHEN p.status = 'error' THEN 1 ELSE 0 END), 0) as error_pages,
         COALESCE(SUM(CASE WHEN p.status = 'pending' THEN 1 ELSE 0 END), 0) as pending_pages,
         COALESCE(SUM(CASE WHEN p.bates_flagged = 1 THEN 1 ELSE 0 END), 0) as flagged_pages
       FROM pages p
       JOIN documents d ON p.document_id = d.id
       WHERE d.case_id = ?`
    )
    .bind(caseId)
    .first();

  const events = await c.env.DB
    .prepare(
      "SELECT COUNT(*) as cnt FROM timeline_events WHERE case_id = ?"
    )
    .bind(caseId)
    .first<{ cnt: number }>();

  const jobs = await c.env.DB
    .prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) as pending,
         COALESCE(SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END), 0) as processing
       FROM job_queue`
    )
    .first<{ pending: number; processing: number }>();

  // Per-document progress
  const docs = await c.env.DB
    .prepare(
      `SELECT d.id, d.filename, d.page_count, d.status, d.document_type,
         d.file_size,
         (SELECT COUNT(*) FROM pages WHERE document_id = d.id AND status = 'completed') as completed_pages,
         (SELECT COUNT(*) FROM pages WHERE document_id = d.id AND status = 'error') as error_pages,
         (SELECT COUNT(*) FROM pages WHERE document_id = d.id AND (bates_number IS NULL OR bates_number = '')) as missing_bates,
         (SELECT COUNT(*) FROM pages WHERE document_id = d.id) as total_pages,
         (SELECT string_agg(DISTINCT te.document_type, ',') FROM timeline_events te WHERE te.document_id = d.id AND te.document_type IS NOT NULL) as tags,
         d.pipeline_stage as doc_pipeline_stage,
         d.validation_notes,
         d.has_bates_range,
         (SELECT COUNT(DISTINCT bates_seq - page_number)
          FROM pages WHERE document_id = d.id
            AND bates_seq IS NOT NULL) as distinct_offsets
       FROM documents d
       WHERE d.case_id = ?
       ORDER BY d.filename`
    )
    .bind(caseId)
    .all();

  // Recent log entries
  const recentLogs = await c.env.DB
    .prepare(
      `SELECT level, source, message, created_at
       FROM app_log
       ORDER BY id DESC LIMIT 5`
    )
    .all();

  return c.json({
    stats,
    pageStats,
    timeline_events: events?.cnt || 0,
    jobs_pending: jobs?.pending || 0,
    jobs_processing: jobs?.processing || 0,
    is_active:
      (jobs?.pending || 0) > 0 ||
      (jobs?.processing || 0) > 0,
    documents: docs.results,
    recent_logs: recentLogs.results,
  });
});

// ── Google OAuth ──────────────────────────────────────

api.get("/auth/google/url", async (c) => {
  const redirectUri = externalUrl(
    c,
    "/auth/google/callback"
  );
  const url = GoogleDriveService.getAuthUrl(
    c.env.GOOGLE_CLIENT_ID,
    redirectUri
  );
  return c.json({ url });
});

export default api;
