import { logger } from "../services/logger.js";
import {
  Env,
  SyncMessage,
  DocumentMessage,
  OcrMessage,
  TimelineMessage,
  NotificationMessage,
  SummaryMessage,
  CaseTimelineMessage,
  MergeTimelineMessage,
  DedupIndividualsMessage,
  CaseOverviewMessage,
  ClassifyDocumentMessage,
  BatesExtractMessage,
  QueueMessage,
  CaseRow,
  DocumentRow,
} from "../types.js";
import { GoogleDriveService } from "../services/google-drive.js";
import { ClaudeService } from "../services/claude.js";
import { EmailService } from "../services/email.js";
import {
  ensurePdfOnDisk,
  getPdfPageCount,
  MAX_INMEMORY_SIZE,
} from "../services/pdf.js";
import { generateId } from "../services/db.js";
import {
  detectBatesFormat,
  batesFromTextDocument,
  pageRef,
} from "../services/bates.js";
import { handleOcr } from "./stages/ocr.js";
import { handleBatesExtract } from "./stages/bates-extract.js";
import { handleDocBatesValidate } from "./stages/doc-bates-validate.js";
import { handleBatesRetry } from "./stages/bates-retry.js";
import { handleCaseBatesValidate } from "./stages/case-bates-validate.js";

const PAGES_PER_BATCH_NORMAL = 10;
const PAGES_PER_BATCH_LARGE = 2;

// Dispatch a single queue message to the appropriate handler
export async function handleMessage(
  msg: QueueMessage,
  env: Env
): Promise<void> {
  switch (msg.type) {
    case "sync":
      await handleSync(msg, env);
      break;
    case "document":
      await handleDocument(msg, env);
      break;
    case "ocr":
      await handleOcr(msg, env);
      break;
    case "bates_extract":
      await handleBatesExtract(msg, env);
      break;
    case "bates_retry":
      await handleBatesRetry(msg, env);
      break;
    case "doc_bates_validate":
      await handleDocBatesValidate(msg, env);
      break;
    case "case_bates_validate":
      await handleCaseBatesValidate(msg, env);
      break;
    case "timeline":
      await handleTimeline(msg, env);
      break;
    case "summary":
      await handleSummary(msg, env);
      break;
    case "case_timeline":
      await handleCaseTimeline(msg, env);
      break;
    case "merge_timeline":
      await handleMergeTimeline(msg, env);
      break;
    case "dedup_individuals":
      await handleDedupIndividuals(msg, env);
      break;
    case "case_overview":
      await handleCaseOverview(msg, env);
      break;
    case "classify_document":
      await handleClassifyDocument(msg, env);
      break;
    case "notification":
      await handleNotification(msg, env);
      break;
  }
}

// ── Sync Handler ─────────────────────────────────────

async function handleSync(
  msg: SyncMessage,
  env: Env
): Promise<void> {
  const drive = new GoogleDriveService(env);

  const caseRow = await env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(msg.caseId)
    .first<CaseRow>();

  if (!caseRow) {
    throw new Error(`Case ${msg.caseId} not found`);
  }

  const files = await drive.listFiles(
    caseRow.google_drive_folder_id
  );

  const newDocIds: string[] = [];

  for (const file of files) {
    const supported =
      file.mimeType === "application/pdf" ||
      file.mimeType ===
        "application/vnd.google-apps.document" ||
      file.mimeType === "text/plain" ||
      file.mimeType === "image/jpeg" ||
      file.mimeType === "image/png" ||
      file.mimeType === "image/tiff";

    if (!supported) continue;

    const existing = await env.DB
      .prepare(
        `SELECT id, google_drive_modified_at, file_checksum
         FROM documents
         WHERE case_id = ? AND google_drive_file_id = ?`
      )
      .bind(msg.caseId, file.id)
      .first<{
        id: string;
        google_drive_modified_at: string | null;
        file_checksum: string | null;
      }>();

    if (existing && !msg.force) {
      if (
        existing.google_drive_modified_at ===
          file.modifiedTime &&
        existing.file_checksum ===
          (file.md5Checksum || null)
      ) {
        continue;
      }

      await env.DB
        .prepare(
          `UPDATE documents
           SET status = 'queued',
               google_drive_modified_at = ?,
               file_checksum = ?,
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(
          file.modifiedTime,
          file.md5Checksum || null,
          existing.id
        )
        .run();

      newDocIds.push(existing.id);
    } else if (!existing) {
      const docId = generateId();
      await env.DB
        .prepare(
          `INSERT INTO documents
           (id, case_id, google_drive_file_id, filename,
            mime_type, file_size, status,
            google_drive_modified_at, file_checksum)
           VALUES (?, ?, ?, ?, ?, ?, 'queued', ?, ?)`
        )
        .bind(
          docId,
          msg.caseId,
          file.id,
          file.name,
          file.mimeType,
          parseInt(file.size || "0", 10),
          file.modifiedTime,
          file.md5Checksum || null
        )
        .run();

      newDocIds.push(docId);
    }
  }

  for (const docId of newDocIds) {
    await env.DOCUMENT_QUEUE.send({
      type: "document",
      documentId: docId,
      force: msg.force,
    } satisfies DocumentMessage);
  }

  logger.info(
    `[sync] Case ${caseRow.name}: ${newDocIds.length} documents queued`
  );
}

// ── Document Handler (Stage 1: Ingest) ───────────────

async function handleDocument(
  msg: DocumentMessage,
  env: Env
): Promise<void> {
  const doc = await env.DB
    .prepare("SELECT * FROM documents WHERE id = ?")
    .bind(msg.documentId)
    .first<DocumentRow>();

  if (!doc) {
    throw new Error(
      `Document ${msg.documentId} not found`
    );
  }

  if (doc.pipeline_stage !== "pending" && !msg.force) {
    logger.info(
      `[doc] ${doc.filename} already ingested (${doc.pipeline_stage}), skipping`
    );
    return;
  }

  await env.DB
    .prepare(
      `UPDATE documents
       SET status = 'processing',
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(msg.documentId)
    .run();

  try {
    // Detect Bates format from all filenames in this case
    const caseFiles = await env.DB
      .prepare(
        "SELECT filename FROM documents WHERE case_id = ?"
      )
      .bind(doc.case_id)
      .all<{ filename: string }>();
    const batesFormat = detectBatesFormat(
      (caseFiles.results || []).map((f) => f.filename)
    );
    const batesDesc =
      batesFormat?.description || undefined;

    const drive = new GoogleDriveService(env);

    if (doc.mime_type === "text/plain") {
      // Plain-text document — no PDF to render, no OCR.
      // The text IS the page content; the Bates comes from
      // the document's header / filename (set raw here and
      // normalized by the bates_extract stage).
      const buf = await drive.downloadFile(
        doc.google_drive_file_id
      );
      const content = new TextDecoder("utf-8").decode(
        new Uint8Array(buf)
      );
      const rawBates = batesFromTextDocument(
        doc.filename,
        content
      );

      await env.DB
        .prepare(
          `UPDATE documents
           SET page_count = 1,
               pipeline_stage = 'ocr_done',
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(msg.documentId)
        .run();

      const pageId = generateId();
      await env.DB
        .prepare(
          `INSERT INTO pages
           (id, document_id, page_number, status,
            pipeline_stage, extracted_text, ocr_confidence,
            bates_number, has_bates_number)
           VALUES (?, ?, 1, 'completed', 'ocr_done', ?, 1.0, ?, ?)
           ON CONFLICT (document_id, page_number)
           DO UPDATE SET
             extracted_text = excluded.extracted_text,
             bates_number = excluded.bates_number,
             has_bates_number = excluded.has_bates_number,
             status = 'completed',
             pipeline_stage = 'ocr_done',
             updated_at = datetime('now')`
        )
        .bind(
          pageId,
          msg.documentId,
          content,
          rawBates,
          rawBates ? 1 : 0
        )
        .run();

      await env.PAGE_QUEUE.send({
        type: "bates_extract",
        documentId: msg.documentId,
      } satisfies BatesExtractMessage);

      logger.info(
        `[doc] ${doc.filename}: text document ingested (bates: ${rawBates || "none"}), queued Bates extraction`
      );
      return;
    }

    if (
      doc.mime_type === "image/jpeg" ||
      doc.mime_type === "image/png" ||
      doc.mime_type === "image/tiff"
    ) {
      // Images — single page, no PDF to process
      await env.DB
        .prepare(
          `UPDATE documents
           SET page_count = 1,
               pipeline_stage = 'ingested',
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(msg.documentId)
        .run();

      const pageId = generateId();
      await env.DB
        .prepare(
          `INSERT INTO pages
           (id, document_id, page_number, status)
           VALUES (?, ?, 1, 'pending')
           ON CONFLICT (document_id, page_number) DO NOTHING`
        )
        .bind(pageId, msg.documentId)
        .run();

      await env.PAGE_QUEUE.send({
        type: "ocr",
        documentId: msg.documentId,
        startPage: 1,
        endPage: 1,
        batesFormatDescription: batesDesc,
        force: msg.force,
      } satisfies OcrMessage);
      return;
    }

    // Download PDF once → disk cache. qpdf reads from
    // there for page count + every OCR/retry slice.
    const pdfPath = await ensurePdfOnDisk(
      msg.documentId,
      async () => {
        if (
          doc.mime_type ===
          "application/vnd.google-apps.document"
        ) {
          return drive.exportAsPdf(
            doc.google_drive_file_id
          );
        }
        return drive.downloadFile(
          doc.google_drive_file_id
        );
      }
    );

    const { stat } = await import("node:fs/promises");
    const fileInfo = await stat(pdfPath);
    const isLarge =
      fileInfo.size > MAX_INMEMORY_SIZE;
    const batchSize = isLarge
      ? PAGES_PER_BATCH_LARGE
      : PAGES_PER_BATCH_NORMAL;

    const pageCount = await getPdfPageCount(pdfPath);

    await env.DB
      .prepare(
        `UPDATE documents
         SET page_count = ?,
             pipeline_stage = 'ingested',
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(pageCount, msg.documentId)
      .run();

    for (let i = 1; i <= pageCount; i++) {
      const pageId = generateId();
      await env.DB
        .prepare(
          `INSERT INTO pages
           (id, document_id, page_number, status)
           VALUES (?, ?, ?, 'pending')
           ON CONFLICT (document_id, page_number) DO NOTHING`
        )
        .bind(pageId, msg.documentId, i)
        .run();
    }

    for (
      let start = 1;
      start <= pageCount;
      start += batchSize
    ) {
      const end = Math.min(
        start + batchSize - 1,
        pageCount
      );
      await env.PAGE_QUEUE.send({
        type: "ocr",
        documentId: msg.documentId,
        startPage: start,
        endPage: end,
        batesFormatDescription: batesDesc,
        force: msg.force,
      } satisfies OcrMessage);
    }

    logger.info(
      `[doc] ${doc.filename}: ${pageCount} pages, ${Math.ceil(pageCount / batchSize)} OCR batches queued`
    );
  } catch (err) {
    const errMsg =
      err instanceof Error ? err.message : String(err);
    await env.DB
      .prepare(
        `UPDATE documents
         SET status = 'error',
             error_message = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(errMsg, msg.documentId)
      .run();
    throw err;
  }
}

// ── Timeline Handler (per-document events + summary) ─

async function handleTimeline(
  msg: TimelineMessage,
  env: Env
): Promise<void> {
  const doc = await env.DB
    .prepare("SELECT * FROM documents WHERE id = ?")
    .bind(msg.documentId)
    .first<DocumentRow>();

  if (!doc) {
    throw new Error(
      `Document ${msg.documentId} not found`
    );
  }

  if (!msg.force) {
    const existing = await env.DB
      .prepare(
        "SELECT COUNT(*) as cnt FROM timeline_events WHERE document_id = ?"
      )
      .bind(msg.documentId)
      .first<{ cnt: number }>();

    if (existing && existing.cnt > 0) {
      logger.info(
        `[timeline] Already exists for ${doc.filename}, skipping`
      );
      return;
    }
  } else {
    await env.DB
      .prepare(
        "DELETE FROM timeline_events WHERE document_id = ?"
      )
      .bind(msg.documentId)
      .run();
  }

  const pages = await env.DB
    .prepare(
      `SELECT page_number, extracted_text, bates_number, bates_prefix
       FROM pages
       WHERE document_id = ?
         AND pipeline_stage IN ('validated', 'canonical')
         AND extracted_text IS NOT NULL
         AND TRIM(extracted_text) != ''
       ORDER BY page_number`
    )
    .bind(msg.documentId)
    .all<{
      page_number: number;
      extracted_text: string | null;
      bates_number: string | null;
      bates_prefix: string | null;
    }>();

  if (!pages.results || pages.results.length === 0) {
    logger.info(
      `[timeline] No pages for ${doc.filename}, skipping`
    );
    return;
  }

  const documentText = pages.results
    .map(
      (p) =>
        `--- Page ${p.page_number} (${pageRef(p.bates_prefix, p.bates_number, doc.filename, p.page_number)}) ---\n${p.extracted_text || "[No text]"}`
    )
    .join("\n\n");

  const batesMapping = pages.results.map((p) => ({
    pageNumber: p.page_number,
    batesNumber: p.bates_number,
    ref: pageRef(
      p.bates_prefix, p.bates_number,
      doc.filename, p.page_number
    ),
  }));

  const claude = new ClaudeService(env);

  const [summary, events] = await Promise.all([
    claude.generateSummary(
      documentText,
      doc.filename
    ),
    claude.extractTimeline(
      documentText,
      doc.filename,
      batesMapping,
      doc.document_type || undefined
    ),
  ]);

  await env.DB
    .prepare(
      `UPDATE documents
       SET summary = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(summary, msg.documentId)
    .run();

  for (const event of events) {
    const eventId = generateId();
    await env.DB
      .prepare(
        `INSERT INTO timeline_events
         (id, case_id, document_id, event_date,
          event_time, event_location,
          event_description, notes, individuals,
          document_type, bates_references,
          source_page_numbers)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        eventId,
        doc.case_id,
        msg.documentId,
        event.date,
        event.time,
        event.location,
        event.description,
        event.notes,
        event.individuals,
        event.documentType,
        event.batesReferences,
        JSON.stringify(event.sourcePageNumbers)
      )
      .run();
  }

  logger.info(
    `[timeline] ${doc.filename}: ${events.length} events extracted`
  );

  await env.NOTIFICATION_QUEUE.send({
    type: "notification",
    caseId: doc.case_id,
    documentIds: [msg.documentId],
    eventType: "documents_processed",
  } satisfies NotificationMessage);
}

// ── Summary Handler ──────────────────────────────────

async function handleSummary(
  msg: SummaryMessage,
  env: Env
): Promise<void> {
  const doc = await env.DB
    .prepare("SELECT * FROM documents WHERE id = ?")
    .bind(msg.documentId)
    .first<DocumentRow>();

  if (!doc) {
    throw new Error(
      `Document ${msg.documentId} not found`
    );
  }

  if (doc.summary && !msg.force) {
    logger.info(
      `[summary] ${doc.filename} already has summary, skipping`
    );
    return;
  }

  const pages = await env.DB
    .prepare(
      `SELECT page_number, extracted_text, bates_number, bates_prefix
       FROM pages
       WHERE document_id = ?
         AND pipeline_stage IN ('validated', 'canonical')
         AND extracted_text IS NOT NULL
         AND TRIM(extracted_text) != ''
       ORDER BY page_number`
    )
    .bind(msg.documentId)
    .all<{
      page_number: number;
      extracted_text: string | null;
      bates_number: string | null;
      bates_prefix: string | null;
    }>();

  if (!pages.results || pages.results.length === 0) {
    return;
  }

  const documentText = pages.results
    .map(
      (p) =>
        `--- Page ${p.page_number} (${pageRef(p.bates_prefix, p.bates_number, doc.filename, p.page_number)}) ---\n${p.extracted_text || "[No text]"}`
    )
    .join("\n\n");

  const claude = new ClaudeService(env);
  const summary = await claude.generateSummary(
    documentText,
    doc.filename
  );

  await env.DB
    .prepare(
      `UPDATE documents
       SET summary = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(summary, msg.documentId)
    .run();

  logger.info(
    `[summary] Generated summary for ${doc.filename}`
  );
}

// ── Case Timeline Handler ────────────────────────────

async function handleCaseTimeline(
  msg: CaseTimelineMessage,
  env: Env
): Promise<void> {
  const doc = await env.DB
    .prepare("SELECT * FROM documents WHERE id = ?")
    .bind(msg.documentId)
    .first<DocumentRow>();

  if (!doc) {
    throw new Error(
      `Document ${msg.documentId} not found`
    );
  }

  const version = msg.version;

  // Load case context so Claude can judge each event's
  // relevance as it reads the pages. Prefer the latest
  // generated case_overview (10-section summary), fall
  // back to the case's manual description, and if neither
  // exists, fall back to just the case name + a warning.
  // Without this, the extractor has no idea what the case
  // is about and produces thousands of off-topic rows.
  const overview = await env.DB
    .prepare(
      `SELECT content FROM case_overviews
       WHERE case_id = ?
       ORDER BY created_at DESC LIMIT 1`
    )
    .bind(msg.caseId)
    .first<{ content: string }>();
  const caseRow = await env.DB
    .prepare(
      "SELECT name, description FROM cases WHERE id = ?"
    )
    .bind(msg.caseId)
    .first<{ name: string; description: string | null }>();

  let caseContext: string;
  if (overview?.content) {
    caseContext = overview.content;
  } else if (caseRow?.description) {
    caseContext = `**Case:** ${caseRow.name}\n\n${caseRow.description}`;
    logger.warn(
      `[case-timeline] ${msg.caseId}: no case overview — falling back to short description. Generate overview first for sharper filtering.`
    );
  } else {
    caseContext = `**Case:** ${caseRow?.name || msg.caseId}\n\n(No case overview or description available. Filtering will be weak — generate a case overview before relying on this timeline.)`;
    logger.warn(
      `[case-timeline] ${msg.caseId}: no overview AND no description — filtering will be minimal`
    );
  }

  // Only process canonical pages
  const pages = await env.DB
    .prepare(
      `SELECT page_number, extracted_text, bates_number, bates_prefix
       FROM pages
       WHERE document_id = ?
         AND is_canonical = 1
         AND extracted_text IS NOT NULL
         AND TRIM(extracted_text) != ''
       ORDER BY page_number`
    )
    .bind(msg.documentId)
    .all<{
      page_number: number;
      extracted_text: string | null;
      bates_number: string | null;
      bates_prefix: string | null;
    }>();

  const docPages = pages.results || [];
  if (docPages.length === 0) {
    logger.info(
      `[case-timeline] ${doc.filename}: no canonical pages, skipping`
    );
    return;
  }

  logger.info(
    `[case-timeline] ${doc.filename}: ${docPages.length} canonical pages to process`
  );

  const claude = new ClaudeService(env);
  let totalEntries = 0;

  const MAX_PAGES_PER_CHUNK = 40;
  const totalChunks = Math.ceil(
    docPages.length / MAX_PAGES_PER_CHUNK
  );

  for (
    let i = 0;
    i < docPages.length;
    i += MAX_PAGES_PER_CHUNK
  ) {
    const chunkNum =
      Math.floor(i / MAX_PAGES_PER_CHUNK) + 1;
    const chunk = docPages.slice(
      i,
      i + MAX_PAGES_PER_CHUNK
    );

    logger.info(
      `[case-timeline] ${doc.filename}: chunk ${chunkNum}/${totalChunks} (${chunk.length} pages)`
    );

    const pageText = chunk
      .map(
        (p) =>
          `--- Page ${p.page_number} [Bates: ${p.bates_number || "UNKNOWN"}] ---\n${p.extracted_text}`
      )
      .join("\n\n");

    const entries =
      await claude.buildTimelineFromPages(
        pageText,
        doc.filename,
        caseContext
      );

    for (const entry of entries) {
      const entryId = generateId();
      await env.DB
        .prepare(
          `INSERT INTO case_timeline
           (id, case_id, version, event_date,
            event_time, event_location, summary,
            notes, individuals, document_type,
            bates_references, source_event_ids)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          entryId,
          msg.caseId,
          version,
          entry.date,
          entry.time,
          entry.location,
          entry.event,
          entry.notes,
          entry.individuals,
          entry.documentType,
          entry.batesReferences,
          "[]"
        )
        .run();
      totalEntries++;
    }
  }

  logger.info(
    `[case-timeline] ${doc.filename}: done — ${totalEntries} entries from ${totalChunks} chunks (v${version})`
  );
}

// ── Merge Timeline Handler ───────────────────────────
// Runs after all per-document case_timeline jobs finish.
// Groups events by date, asks Claude which ones describe
// the same incident, writes merged entries (is_merged=1).
// Then queues dedup_individuals on the merged data.

async function handleMergeTimeline(
  msg: MergeTimelineMessage,
  env: Env
): Promise<void> {
  // Self-delay if timeline jobs still running
  const pending = await env.DB
    .prepare(
      `SELECT COUNT(*) as cnt FROM job_queue
       WHERE payload LIKE '%"type":"case_timeline"%'
         AND payload LIKE ?
         AND status IN ('pending', 'processing')`
    )
    .bind(`%${msg.caseId}%`)
    .first<{ cnt: number }>();

  if (pending && pending.cnt > 0) {
    logger.info(
      `[merge-timeline] ${msg.caseId}: ${pending.cnt} timeline jobs still running, retrying in 60s`
    );
    const runAfter = new Date(Date.now() + 60_000)
      .toISOString()
      .replace("T", " ")
      .slice(0, 19);
    await env.DB
      .prepare(
        `INSERT INTO job_queue (id, queue, payload, run_after)
         VALUES (?, 'timeline', ?, ?)`
      )
      .bind(
        generateId(),
        JSON.stringify(msg),
        runAfter
      )
      .run();
    return;
  }

  // Load all raw (unmerged) events for this version
  const raw = await env.DB
    .prepare(
      `SELECT id, event_date, event_time,
              event_location, summary, notes,
              individuals, document_type,
              bates_references, source_event_ids
       FROM case_timeline
       WHERE case_id = ? AND version = ?
         AND is_merged = 0
       ORDER BY event_date, event_time`
    )
    .bind(msg.caseId, msg.version)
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
      source_event_ids: string | null;
    }>();

  const events = raw.results || [];
  if (events.length === 0) {
    logger.info(
      `[merge-timeline] ${msg.caseId}: no events to merge`
    );
    // Still queue individual dedup
    await env.TIMELINE_QUEUE.send({
      type: "dedup_individuals",
      caseId: msg.caseId,
      version: msg.version,
    });
    return;
  }

  // Group by date
  const byDate = new Map<string, typeof events>();
  for (const e of events) {
    const key = e.event_date || "undated";
    if (!byDate.has(key)) byDate.set(key, []);
    byDate.get(key)!.push(e);
  }

  const claude = new ClaudeService(env);
  let mergedCount = 0;
  let singletonCount = 0;

  for (const [, dateEvents] of byDate) {
    if (dateEvents.length <= 1) {
      // Single event on this date — promote directly
      for (const e of dateEvents) {
        await writeMergedEvent(env, msg, e, [e.id]);
      }
      singletonCount += dateEvents.length;
      continue;
    }

    // Ask Claude which events are duplicates
    const groups = await claude.mergeTimelineEvents(
      dateEvents.map((e) => ({
        id: e.id,
        time: e.event_time,
        summary: e.summary,
        notes: e.notes,
        individuals: e.individuals,
        batesReferences: e.bates_references,
        documentType: e.document_type,
      }))
    );

    // Track which events were grouped
    const grouped = new Set<string>();
    for (const group of groups) {
      if (group.length < 2) continue;
      const members = dateEvents.filter(
        (e) => group.includes(e.id)
      );
      if (members.length < 2) continue;

      // Merge: keep longest summary, combine the rest
      members.sort(
        (a, b) =>
          (b.notes?.length || 0) -
          (a.notes?.length || 0)
      );
      const primary = members[0];

      // Combine Bates refs
      const allBates = members
        .map((m) => m.bates_references)
        .filter(Boolean)
        .join("; ");

      // Union individuals
      const allIndividuals = new Set<string>();
      for (const m of members) {
        if (m.individuals) {
          for (const name of m.individuals
            .split(";")
            .map((s) => s.trim())
            .filter(Boolean)) {
            allIndividuals.add(name);
          }
        }
      }

      // Combine notes (deduplicated)
      const noteSet = new Set<string>();
      for (const m of members) {
        if (m.notes) noteSet.add(m.notes);
      }
      const combinedNotes =
        Array.from(noteSet).join(" ... ");

      await writeMergedEvent(env, msg, {
        ...primary,
        bates_references: allBates || null,
        individuals: allIndividuals.size > 0
          ? Array.from(allIndividuals).join("; ")
          : null,
        notes: combinedNotes || primary.notes,
      }, members.map((m) => m.id));

      for (const m of members) grouped.add(m.id);
      mergedCount++;
    }

    // Promote ungrouped events as-is
    for (const e of dateEvents) {
      if (!grouped.has(e.id)) {
        await writeMergedEvent(env, msg, e, [e.id]);
        singletonCount++;
      }
    }
  }

  logger.info(
    `[merge-timeline] ${msg.caseId}: ${mergedCount} groups merged, ${singletonCount} singletons promoted (v${msg.version})`
  );

  // Queue individual dedup on the merged data
  await env.TIMELINE_QUEUE.send({
    type: "dedup_individuals",
    caseId: msg.caseId,
    version: msg.version,
  });
}

async function writeMergedEvent(
  env: Env,
  msg: MergeTimelineMessage,
  event: {
    event_date: string | null;
    event_time: string | null;
    event_location: string | null;
    summary: string;
    notes: string | null;
    individuals: string | null;
    document_type: string | null;
    bates_references: string | null;
  },
  sourceIds: string[]
): Promise<void> {
  await env.DB
    .prepare(
      `INSERT INTO case_timeline
       (id, case_id, version, event_date, event_time,
        event_location, summary, notes, individuals,
        document_type, bates_references,
        source_event_ids, is_merged)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    )
    .bind(
      generateId(),
      msg.caseId,
      msg.version,
      event.event_date,
      event.event_time,
      event.event_location,
      event.summary,
      event.notes,
      event.individuals,
      event.document_type,
      event.bates_references,
      JSON.stringify(sourceIds)
    )
    .run();
}

// ── Dedup Individuals Handler ────────────────────────
// Runs after timeline merge. Self-delays if merge jobs
// are still in flight, then calls Claude to merge
// duplicate name forms into canonical groups.

async function handleDedupIndividuals(
  msg: DedupIndividualsMessage,
  env: Env
): Promise<void> {
  // Check if timeline or merge jobs are still running
  const pending = await env.DB
    .prepare(
      `SELECT COUNT(*) as cnt FROM job_queue
       WHERE (payload LIKE '%"type":"case_timeline"%'
              OR payload LIKE '%"type":"merge_timeline"%')
         AND payload LIKE ?
         AND status IN ('pending', 'processing')`
    )
    .bind(`%${msg.caseId}%`)
    .first<{ cnt: number }>();

  if (pending && pending.cnt > 0) {
    logger.info(
      `[dedup] ${msg.caseId}: ${pending.cnt} timeline/merge jobs still running, retrying in 60s`
    );
    // Compute run_after in JS — sqlite's multi-arg
    // datetime() isn't valid pg. Matches the stored
    // `YYYY-MM-DD HH:MM:SS` UTC format.
    const runAfter = new Date(Date.now() + 60_000)
      .toISOString()
      .replace("T", " ")
      .slice(0, 19);
    await env.DB
      .prepare(
        `INSERT INTO job_queue (id, queue, payload, run_after)
         VALUES (?, 'timeline', ?, ?)`
      )
      .bind(
        generateId(),
        JSON.stringify(msg),
        runAfter
      )
      .run();
    return;
  }

  // Check if already deduped for this version
  const key = `individual_dedup_${msg.caseId}_${msg.version}`;
  const existing = await env.DB
    .prepare(
      "SELECT key FROM settings WHERE key = ?"
    )
    .bind(key)
    .first();

  if (existing) {
    logger.info(
      `[dedup] ${msg.caseId}: already deduped for v${msg.version}, skipping`
    );
    return;
  }

  // Collect unique names from timeline events
  const events = await env.DB
    .prepare(
      `SELECT individuals FROM case_timeline
       WHERE case_id = ? AND version = ?
         AND is_merged = 1
         AND individuals IS NOT NULL
         AND individuals != ''`
    )
    .bind(msg.caseId, msg.version)
    .all<{ individuals: string }>();

  const nameSet = new Set<string>();
  for (const ev of events.results || []) {
    for (const raw of ev.individuals
      .split(";")
      .map((s: string) => s.trim())
      .filter((s: string) => s.length > 0)) {
      const m = raw.match(/^(.+?)\s*\([^)]+\)\s*$/);
      const name = m ? m[1].trim() : raw.trim();
      if (name && name !== "?") nameSet.add(name);
    }
  }

  const names = Array.from(nameSet);
  if (names.length < 2) {
    logger.info(
      `[dedup] ${msg.caseId}: only ${names.length} name(s), nothing to dedup`
    );
    return;
  }

  const claude = new ClaudeService(env);
  const groups =
    await claude.deduplicateIndividuals(names);

  await env.DB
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
    `[dedup] ${msg.caseId}: ${names.length} names → ${groups.length} groups`
  );
}

// ── Classify Document Handler ────────────────────────
//
// Assigns documents.document_type using a short Claude
// classification call. Runs idempotently — skips docs that
// already have a document_type set.

async function handleClassifyDocument(
  msg: ClassifyDocumentMessage,
  env: Env
): Promise<void> {
  const doc = await env.DB
    .prepare("SELECT * FROM documents WHERE id = ?")
    .bind(msg.documentId)
    .first<DocumentRow>();

  if (!doc) {
    throw new Error(
      `Document ${msg.documentId} not found`
    );
  }

  if (doc.document_type && !msg.force) {
    logger.info(
      `[classify] ${doc.filename} already classified (${doc.document_type}), skipping`
    );
    return;
  }

  // Pull the first page with real text so Claude has
  // something concrete to classify on. We don't need the
  // whole doc — filename + summary + first page is plenty.
  const firstPage = await env.DB
    .prepare(
      `SELECT extracted_text FROM pages
       WHERE document_id = ?
         AND extracted_text IS NOT NULL
         AND TRIM(extracted_text) != ''
       ORDER BY page_number
       LIMIT 1`
    )
    .bind(msg.documentId)
    .first<{ extracted_text: string | null }>();

  const firstPageText = firstPage?.extracted_text || "";
  if (!firstPageText && !doc.summary) {
    logger.info(
      `[classify] ${doc.filename} has no text or summary, skipping`
    );
    return;
  }

  const claude = new ClaudeService(env);
  const label = await claude.classifyDocument(
    doc.filename,
    doc.summary,
    firstPageText
  );

  if (!label) {
    logger.warn(
      `[classify] ${doc.filename}: no label returned`
    );
    return;
  }

  await env.DB
    .prepare(
      `UPDATE documents
       SET document_type = ?, updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(label, msg.documentId)
    .run();

  logger.info(
    `[classify] ${doc.filename} → ${label}`
  );
}

// ── Case Overview Handler ────────────────────────────
//
// Generates a 10-section case summary from the per-doc
// summaries + document_types. Ensures each doc has a
// summary and document_type before building the overview;
// missing ones are generated inline. Every run appends a
// new row to case_overviews — history is preserved.

async function handleCaseOverview(
  msg: CaseOverviewMessage,
  env: Env
): Promise<void> {
  const caseRow = await env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(msg.caseId)
    .first<CaseRow>();

  if (!caseRow) {
    throw new Error(`Case ${msg.caseId} not found`);
  }

  const docs = await env.DB
    .prepare(
      `SELECT id, filename, document_type, summary,
              page_count, pipeline_stage
       FROM documents
       WHERE case_id = ?
       ORDER BY filename`
    )
    .bind(msg.caseId)
    .all<{
      id: string;
      filename: string;
      document_type: string | null;
      summary: string | null;
      page_count: number | null;
      pipeline_stage: string;
    }>();

  const docRows = docs.results || [];
  if (docRows.length === 0) {
    throw new Error(
      `Case ${caseRow.name} has no documents — nothing to summarize`
    );
  }

  const claude = new ClaudeService(env);

  // Enrich each doc with summary + document_type if missing.
  // Skip docs that aren't past OCR yet — they have no text.
  const enriched: Array<{
    filename: string;
    documentType: string | null;
    summary: string | null;
    pageCount: number | null;
    batesRange: string | null;
  }> = [];

  for (const d of docRows) {
    let summary = d.summary;
    let docType = d.document_type;

    // Ensure summary
    if (!summary) {
      const pages = await env.DB
        .prepare(
          `SELECT page_number, extracted_text, bates_number, bates_prefix
           FROM pages
           WHERE document_id = ?
             AND extracted_text IS NOT NULL
             AND TRIM(extracted_text) != ''
           ORDER BY page_number`
        )
        .bind(d.id)
        .all<{
          page_number: number;
          extracted_text: string | null;
          bates_number: string | null;
          bates_prefix: string | null;
        }>();

      const docPages = pages.results || [];
      if (docPages.length > 0) {
        const docText = docPages
          .map(
            (p) =>
              `--- Page ${p.page_number} (${pageRef(p.bates_prefix, p.bates_number, d.filename, p.page_number)}) ---\n${p.extracted_text || ""}`
          )
          .join("\n\n");

        summary = await claude.generateSummary(
          docText,
          d.filename
        );

        await env.DB
          .prepare(
            `UPDATE documents
             SET summary = ?, updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(summary, d.id)
          .run();

        logger.info(
          `[case-overview] generated summary for ${d.filename}`
        );
      }
    }

    // Ensure document_type
    if (!docType && (summary || d.pipeline_stage !== "pending")) {
      const firstPage = await env.DB
        .prepare(
          `SELECT extracted_text FROM pages
           WHERE document_id = ?
             AND extracted_text IS NOT NULL
             AND TRIM(extracted_text) != ''
           ORDER BY page_number LIMIT 1`
        )
        .bind(d.id)
        .first<{ extracted_text: string | null }>();

      const firstText = firstPage?.extracted_text || "";
      if (summary || firstText) {
        docType = await claude.classifyDocument(
          d.filename,
          summary,
          firstText
        );
        if (docType) {
          await env.DB
            .prepare(
              `UPDATE documents
               SET document_type = ?,
                   updated_at = datetime('now')
               WHERE id = ?`
            )
            .bind(docType, d.id)
            .run();
          logger.info(
            `[case-overview] classified ${d.filename} → ${docType}`
          );
        }
      }
    }

    // Bates range for the doc — helps Claude reference
    // specific pages by Bates when filling section 7.
    const range = await env.DB
      .prepare(
        `SELECT MIN(bates_number) as lo,
                MAX(bates_number) as hi
         FROM pages
         WHERE document_id = ?
           AND bates_number IS NOT NULL`
      )
      .bind(d.id)
      .first<{ lo: string | null; hi: string | null }>();

    const batesRange =
      range?.lo && range?.hi
        ? range.lo === range.hi
          ? range.lo
          : `${range.lo}–${range.hi}`
        : null;

    enriched.push({
      filename: d.filename,
      documentType: docType,
      summary,
      pageCount: d.page_count,
      batesRange,
    });
  }

  const content = await claude.generateCaseOverview(
    caseRow.name,
    caseRow.description,
    enriched
  );

  const overviewId = generateId();
  await env.DB
    .prepare(
      `INSERT INTO case_overviews
       (id, case_id, content, source, model,
        document_count, notes)
       VALUES (?, ?, ?, 'generated', ?, ?, ?)`
    )
    .bind(
      overviewId,
      msg.caseId,
      content,
      "claude-sonnet-4-6",
      enriched.length,
      null
    )
    .run();

  logger.info(
    `[case-overview] ${caseRow.name}: generated from ${enriched.length} documents`
  );
}

// ── Notification Handler ─────────────────────────────

async function handleNotification(
  msg: NotificationMessage,
  env: Env
): Promise<void> {
  const caseRow = await env.DB
    .prepare("SELECT name FROM cases WHERE id = ?")
    .bind(msg.caseId)
    .first<{ name: string }>();

  if (!caseRow) return;

  const docNames: string[] = [];
  let totalEvents = 0;
  let totalFlagged = 0;

  for (const docId of msg.documentIds) {
    const doc = await env.DB
      .prepare(
        "SELECT filename FROM documents WHERE id = ?"
      )
      .bind(docId)
      .first<{ filename: string }>();

    if (doc) docNames.push(doc.filename);

    const eventCount = await env.DB
      .prepare(
        "SELECT COUNT(*) as cnt FROM timeline_events WHERE document_id = ?"
      )
      .bind(docId)
      .first<{ cnt: number }>();

    totalEvents += eventCount?.cnt || 0;

    const flagged = await env.DB
      .prepare(
        "SELECT COUNT(*) as cnt FROM pages WHERE document_id = ? AND bates_flagged = 1"
      )
      .bind(docId)
      .first<{ cnt: number }>();

    totalFlagged += flagged?.cnt || 0;
  }

  const email = new EmailService(env);
  await email.sendProcessingComplete(
    caseRow.name,
    docNames,
    totalEvents,
    totalFlagged
  );
}
