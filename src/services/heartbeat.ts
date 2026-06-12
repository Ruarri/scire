import { D1Like } from "../db.js";
import {
  Env,
  OcrMessage,
  BatesExtractMessage,
  CaseBatesValidateMessage,
} from "../types.js";
import { logger } from "./logger.js";

// Heartbeat — periodic self-healing for known stuck
// conditions the queue processor can't fix on its own.
//
// Every check is additive or non-destructive:
// - requeue orphaned work
// - nudge pipeline stages that got stuck between handlers
// - clean up stale failed queue rows
//
// Explicitly OUT OF SCOPE (require human judgment):
// - Data overrides (Bates values, manual validation bypass)
// - Destructive ops (drop data, force-reprocess whole docs)
// - Operational changes (concurrency, plan, env vars)
// - Process / VM restarts
//
// Each tick runs all checks in sequence; each check is
// idempotent on its own and capped per tick so a pathology
// can't snowball.

const MAX_REQUEUES_PER_TICK = 100;
const ORPHAN_PROCESSING_MIN = 15; // minutes
const STALE_FAILED_HOURS = 1; // nothing in this system legitimately lingers as failed longer than that

// Text timestamp N minutes / hours before now, in the
// `YYYY-MM-DD HH:MM:SS` UTC format the app stores in the DB.
// Used to compare `updated_at < cutoff` — portable across
// sqlite and pg (sqlite's julianday() is dialect-specific).
function minutesAgoUtc(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000)
    .toISOString()
    .replace("T", " ")
    .slice(0, 19);
}

function hoursAgoUtc(hours: number): string {
  return minutesAgoUtc(hours * 60);
}

export class Heartbeat {
  private db: D1Like;
  private env: Env;
  private interval: ReturnType<typeof setInterval> | null =
    null;
  private running = false;
  private stopped = false;

  constructor(db: D1Like, env: Env) {
    this.db = db;
    this.env = env;
  }

  start(intervalMs: number): void {
    if (intervalMs <= 0) {
      logger.info("[heartbeat] disabled (interval <= 0)");
      return;
    }
    logger.info(
      `[heartbeat] started (interval: ${intervalMs}ms)`
    );
    this.interval = setInterval(
      () => this.tick(),
      intervalMs
    );
    // Fire once immediately so first-boot conditions
    // get handled without waiting a full interval.
    this.tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  private async tick(): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      // Memory snapshot — logged every tick so we can
      // see the actual production ceiling and tune
      // concurrency without guessing. RSS is the real
      // OS-level footprint; heapUsed is V8 managed heap;
      // external is C++ allocations (Buffers, ArrayBuffers).
      const mem = process.memoryUsage();
      logger.info(
        `[heartbeat] memory: RSS ${(mem.rss / 1024 / 1024).toFixed(0)} MB, heap ${(mem.heapUsed / 1024 / 1024).toFixed(0)} MB, external ${(mem.external / 1024 / 1024).toFixed(0)} MB, buffers ${(mem.arrayBuffers / 1024 / 1024).toFixed(0)} MB`
      );

      await this.resetOrphanProcessingJobs();
      await this.requeueOrphanOcrPages();
      await this.advanceStuckOcrDoneDocs();
      await this.rescueBatesRetrying();
      await this.triggerPendingCaseBatesValidate();
      await this.retryErroredDocuments();
      await this.rescueEmptyPages();
      await this.cleanStaleFailedJobs();
    } catch (err) {
      logger.error(
        `[heartbeat] tick error`,
        err instanceof Error ? err.message : String(err)
      );
    } finally {
      this.running = false;
    }
  }

  // ── Check 1: orphan processing jobs ─────────────────
  // A job sitting in 'processing' with updated_at unchanged
  // for >15 min is orphaned — the worker that claimed it
  // died without finishing. Reset to pending for re-claim.
  //
  // (The queue processor already does this on startup, but
  // that only helps after a restart; heartbeat catches
  // in-run orphans from handlers that hang on a fetch.)
  private async resetOrphanProcessingJobs(): Promise<void> {
    // Compute cutoff in JS for portability between sqlite
    // and pg (julianday is sqlite-only). Matches the stored
    // `YYYY-MM-DD HH:MM:SS` UTC text format.
    const cutoff = minutesAgoUtc(ORPHAN_PROCESSING_MIN);
    const stale = await this.db
      .prepare(
        `SELECT id FROM job_queue
         WHERE status = 'processing'
           AND updated_at < ?`
      )
      .bind(cutoff)
      .all<{ id: string }>();
    const rows = stale.results || [];
    if (rows.length === 0) return;

    await this.db
      .prepare(
        `UPDATE job_queue
         SET status = 'pending',
             updated_at = datetime('now')
         WHERE status = 'processing'
           AND updated_at < ?`
      )
      .bind(cutoff)
      .run();

    logger.warn(
      `[heartbeat] reset ${rows.length} orphan processing job(s) (stuck >${ORPHAN_PROCESSING_MIN}min)`
    );
  }

  // ── Check 2: orphan OCR pages ───────────────────────
  // Doc finished ingest (pipeline_stage = 'ingested') and
  // has pages at pipeline_stage = 'pending' that have no
  // active OCR job. Happens when an OCR batch hit
  // max_retries and a subset of its pages never got a
  // successful extraction. Queue per-page OCR (force) so
  // each one retries on its own.
  private async requeueOrphanOcrPages(): Promise<void> {
    const rows = await this.db
      .prepare(
        `SELECT p.document_id, p.page_number
         FROM pages p
         JOIN documents d ON d.id = p.document_id
         WHERE d.pipeline_stage = 'ingested'
           AND p.pipeline_stage = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM job_queue jq
             WHERE jq.status IN ('pending','processing')
               AND jq.payload LIKE '%"type":"ocr"%'
               AND jq.payload LIKE '%"documentId":"' || p.document_id || '"%'
               AND jq.payload LIKE '%"startPage":' || p.page_number || ',%'
           )
         LIMIT ?`
      )
      .bind(MAX_REQUEUES_PER_TICK)
      .all<{ document_id: string; page_number: number }>();
    const orphans = rows.results || [];
    if (orphans.length === 0) return;

    for (const p of orphans) {
      await this.env.PAGE_QUEUE.send({
        type: "ocr",
        documentId: p.document_id,
        startPage: p.page_number,
        endPage: p.page_number,
        force: true,
      } satisfies OcrMessage);
    }

    logger.warn(
      `[heartbeat] requeued ${orphans.length} orphan OCR page(s) across ingested docs`
    );
  }

  // ── Check 3: docs stuck at ingested, all pages OCR'd ─
  // If every page is past 'pending' (OCR succeeded or
  // skipped) but the document is still at 'ingested', the
  // advancement logic in checkOcrComplete never fired
  // (usually because the last completing page crashed
  // post-UPDATE, pre-advance). Advance to ocr_done and
  // queue bates_extract.
  private async advanceStuckOcrDoneDocs(): Promise<void> {
    const rows = await this.db
      .prepare(
        `SELECT d.id
         FROM documents d
         WHERE d.pipeline_stage = 'ingested'
           AND NOT EXISTS (
             SELECT 1 FROM pages
             WHERE document_id = d.id
               AND pipeline_stage = 'pending'
           )
           AND EXISTS (
             SELECT 1 FROM pages
             WHERE document_id = d.id
           )`
      )
      .all<{ id: string }>();
    const docs = rows.results || [];
    if (docs.length === 0) return;

    for (const d of docs) {
      await this.db
        .prepare(
          `UPDATE documents
           SET pipeline_stage = 'ocr_done',
               updated_at = datetime('now')
           WHERE id = ? AND pipeline_stage = 'ingested'`
        )
        .bind(d.id)
        .run();
      await this.env.PAGE_QUEUE.send({
        type: "bates_extract",
        documentId: d.id,
      } satisfies BatesExtractMessage);
    }

    logger.warn(
      `[heartbeat] advanced ${docs.length} stuck-at-ingested doc(s) to ocr_done`
    );
  }

  // ── Check 3b: docs stuck at bates_retrying ──────────
  // Retry jobs are all done (completed or permanently
  // failed) but the document never advanced because the
  // last-sibling check in bates-retry didn't fire. Queue
  // revalidation to unstick them.
  private async rescueBatesRetrying(): Promise<void> {
    const stuck = await this.db
      .prepare(
        `SELECT d.id, d.filename
         FROM documents d
         WHERE d.pipeline_stage = 'bates_retrying'
           AND NOT EXISTS (
             SELECT 1 FROM job_queue j
             WHERE j.status IN ('pending', 'processing')
               AND j.payload LIKE '%' || d.id || '%'
               AND j.payload LIKE '%bates_retry%'
           )`
      )
      .all<{ id: string; filename: string }>();

    const docs = stuck.results || [];
    if (docs.length === 0) return;

    for (const d of docs.slice(0, MAX_REQUEUES_PER_TICK)) {
      await this.env.PAGE_QUEUE.send({
        type: "doc_bates_validate",
        documentId: d.id,
        revalidate: true,
        force: true,
      });
    }

    logger.info(
      `[heartbeat] unstuck ${docs.length} doc(s) at bates_retrying with no pending retry jobs — queued revalidation`
    );
  }

  // ── Check 4: cases awaiting case_bates_validate ─────
  // Every doc in the case is bates_validated, but
  // case.bates_validation_status is still 'pending' and no
  // case_bates_validate job is queued. Happens when a
  // manual Bates override sets docs to bates_validated
  // without going through the normal handler. Queue the
  // case-level validation.
  private async triggerPendingCaseBatesValidate(): Promise<void> {
    // Two conditions trigger case-level validation:
    // 1. Case never passed (bates_validation_status != 'passed')
    //    AND all docs are bates_validated or ready
    // 2. Case already passed BUT some docs are still at
    //    bates_validated (not yet advanced to ready) — means
    //    a doc was fixed/added after the case first passed
    //    and needs re-validation to get canonical marking.
    const rows = await this.db
      .prepare(
        `SELECT c.id FROM cases c
         WHERE EXISTS (
             SELECT 1 FROM documents
             WHERE case_id = c.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM documents
             WHERE case_id = c.id
               AND pipeline_stage NOT IN ('bates_validated','ready')
           )
           AND (
             c.bates_validation_status IS DISTINCT FROM 'passed'
             OR EXISTS (
               SELECT 1 FROM documents
               WHERE case_id = c.id
                 AND pipeline_stage = 'bates_validated'
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM job_queue
             WHERE status IN ('pending','processing')
               AND payload LIKE '%"type":"case_bates_validate"%'
               AND payload LIKE '%"caseId":"' || c.id || '"%'
           )`
      )
      .all<{ id: string }>();
    const cases = rows.results || [];
    if (cases.length === 0) return;

    for (const cs of cases) {
      await this.env.PAGE_QUEUE.send({
        type: "case_bates_validate",
        caseId: cs.id,
      } satisfies CaseBatesValidateMessage);
    }

    logger.warn(
      `[heartbeat] queued case_bates_validate for ${cases.length} case(s) whose docs are all validated`
    );
  }

  // ── Check 6: retry errored documents ────────────────
  // Documents stuck in status='error' with no active jobs
  // may be fixable by a code change that landed after the
  // error was recorded (e.g. qpdf deployed after encrypted
  // PDFs first failed). Requeue them for a fresh attempt.
  // Cap at MAX_DOC_RETRIES per document so genuinely broken
  // files don't loop forever. Tracked via the job_queue
  // attempts on the most recent document-type job.
  private async retryErroredDocuments(): Promise<void> {
    const MAX_DOC_RETRIES = 3;
    // Only auto-retry docs that failed with a code error
    // (ingest crash, encryption, network) AND are safe to
    // reprocess without human judgment or OOM risk.
    //
    // Two categories we log-but-don't-touch:
    //  - bates_failed: data-quality outcome, needs human
    //  - large files (>200 MB): reprocessing on a 2 GB box
    //    risks OOM; flag so operator can handle manually
    const SAFE_FILE_SIZE = 200 * 1024 * 1024;

    // First: log any large or bates-quality errors so
    // they're visible without SSH. For bates_failed docs we
    // emit a richer diagnostic line (missing-Bates count,
    // total pages, min OCR confidence) so an operator can
    // triage from the logs page alone — does this need
    // override-bates (OCR misread) or accept-bates (real
    // gap)? Low min-confidence is a strong tell for OCR
    // misread rather than a real gap. See docs/QUEUE-FIX.md
    // Pattern G.1 for the case that motivated this.
    const flagged = await this.db
      .prepare(
        `SELECT d.id, d.filename, d.pipeline_stage,
                d.file_size, d.error_message, d.page_count,
                (SELECT COUNT(*) FROM pages p
                   WHERE p.document_id = d.id
                     AND (p.bates_number IS NULL
                          OR p.bates_number = '')) AS missing_bates,
                (SELECT MIN(p.bates_confidence) FROM pages p
                   WHERE p.document_id = d.id
                     AND p.bates_number IS NOT NULL
                     AND p.bates_confidence IS NOT NULL) AS min_conf,
                (SELECT COUNT(*) FROM pages p
                   WHERE p.document_id = d.id
                     AND p.bates_number IS NOT NULL
                     AND p.bates_confidence < 0.8) AS low_conf_pages
         FROM documents d
         WHERE d.status = 'error'
           AND (d.pipeline_stage IN (
                  'bates_failed', 'bates_validated'
                )
                OR COALESCE(d.file_size, 0) >= ?)
           AND NOT EXISTS (
             SELECT 1 FROM job_queue jq
             WHERE jq.status IN ('pending','processing')
               AND jq.payload LIKE '%"documentId":"' || d.id || '"%'
           )`
      )
      .bind(SAFE_FILE_SIZE)
      .all<{
        id: string;
        filename: string;
        pipeline_stage: string;
        file_size: number | null;
        error_message: string | null;
        page_count: number | null;
        missing_bates: number | null;
        min_conf: number | null;
        low_conf_pages: number | null;
      }>();
    if ((flagged.results || []).length > 0) {
      for (const f of flagged.results!) {
        const sizeMb = f.file_size
          ? (f.file_size / 1024 / 1024).toFixed(0)
          : "?";
        const err = (f.error_message || "unknown error").slice(0, 120);
        const base = `[heartbeat] needs attention: ${f.filename} (${sizeMb} MB, ${f.pipeline_stage}) — ${err}`;

        if (f.pipeline_stage === "bates_failed") {
          // Gap size is a shortcut for "is this fixable
          // in isolation (one override) vs requires a
          // full re-OCR pass". Low min_conf or many
          // low_conf pages strongly suggest OCR error
          // rather than a real gap in the source.
          const missing = f.missing_bates ?? 0;
          const pages = f.page_count ?? 0;
          const minConf = f.min_conf != null
            ? f.min_conf.toFixed(2)
            : "n/a";
          const lowConf = f.low_conf_pages ?? 0;
          const hint =
            missing <= 2 && (f.min_conf ?? 1) < 0.8
              ? "likely OCR misread — try override-bates on the gap page"
              : missing === 0
                ? "values present but fail contiguity — consider accept-bates if human-verified"
                : "multi-page gap — inspect bates-history, then override-bates or accept-bates";
          logger.warn(
            `${base} | missing=${missing}/${pages} pages, min_conf=${minConf}, low_conf_pages=${lowConf} | hint: ${hint} | docId=${f.id}`
          );
        } else {
          logger.warn(base);
        }
      }
    }

    // Then: auto-retry small code-error docs
    const rows = await this.db
      .prepare(
        `SELECT d.id, d.filename FROM documents d
         WHERE d.status = 'error'
           AND d.pipeline_stage NOT IN (
             'bates_failed', 'bates_validated', 'ready'
           )
           AND COALESCE(d.file_size, 0) < ?
           AND NOT EXISTS (
             SELECT 1 FROM job_queue jq
             WHERE jq.status IN ('pending','processing')
               AND jq.payload LIKE '%"documentId":"' || d.id || '"%'
           )
           AND (
             SELECT COALESCE(MAX(attempts), 0)
             FROM job_queue
             WHERE payload LIKE '%"type":"document"%'
               AND payload LIKE '%"documentId":"' || d.id || '"%'
           ) < ?
         LIMIT ?`
      )
      .bind(SAFE_FILE_SIZE, MAX_DOC_RETRIES, MAX_REQUEUES_PER_TICK)
      .all<{ id: string; filename: string }>();
    const docs = rows.results || [];
    if (docs.length === 0) return;

    for (const d of docs) {
      // Reset the document to queued so handleDocument
      // runs fresh. Don't wipe pages — if some pages
      // already have good OCR, the idempotent handlers
      // will skip them.
      await this.db
        .prepare(
          `UPDATE documents
           SET status = 'queued',
               error_message = NULL,
               pipeline_stage = 'pending',
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(d.id)
        .run();

      await this.env.DOCUMENT_QUEUE.send({
        type: "document" as const,
        documentId: d.id,
        force: true,
      });
    }

    logger.warn(
      `[heartbeat] requeued ${docs.length} errored doc(s) for retry: ${docs.map((d) => d.filename).join(", ")}`
    );
  }

  // ── Check 7: pages with no text in completed docs ───
  // A doc can reach bates_validated or ready (via manual
  // Bates override, heartbeat advancement, or a race)
  // with pages that never got OCR text. Those pages sit
  // invisible because earlier checks only scan docs at
  // 'ingested'. This check finds pages with null/empty
  // extracted_text in ANY doc past ingest and requeues
  // per-page OCR.
  private async rescueEmptyPages(): Promise<void> {
    const rows = await this.db
      .prepare(
        `SELECT p.document_id, p.page_number
         FROM pages p
         JOIN documents d ON d.id = p.document_id
         WHERE d.pipeline_stage NOT IN ('pending')
           AND (p.extracted_text IS NULL
                OR TRIM(p.extracted_text) = '')
           AND p.status != 'error'
           AND p.pipeline_stage = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM job_queue jq
             WHERE jq.status IN ('pending','processing')
               AND jq.payload LIKE '%"type":"ocr"%'
               AND jq.payload LIKE '%"documentId":"'
                 || p.document_id || '"%'
               AND jq.payload LIKE '%"startPage":'
                 || p.page_number || ',%'
           )
         LIMIT ?`
      )
      .bind(MAX_REQUEUES_PER_TICK)
      .all<{
        document_id: string;
        page_number: number;
      }>();
    const orphans = rows.results || [];
    if (orphans.length === 0) return;

    for (const p of orphans) {
      await this.env.PAGE_QUEUE.send({
        type: "ocr",
        documentId: p.document_id,
        startPage: p.page_number,
        endPage: p.page_number,
        force: true,
      } satisfies OcrMessage);
    }

    logger.warn(
      `[heartbeat] rescued ${orphans.length} empty page(s) in completed docs — requeued OCR`
    );
  }

  // ── Check 5: stale failed jobs ──────────────────────
  // Failed queue rows clutter the Jobs UI. Nothing in this
  // system legitimately stays failed for longer than an
  // hour — either the underlying error has been fixed and
  // a new job replaced it, or it's going to be requeued by
  // a heartbeat check above, or the operator has moved on.
  // Drop anything older.
  private async cleanStaleFailedJobs(): Promise<void> {
    const cutoff = hoursAgoUtc(STALE_FAILED_HOURS);
    const rows = await this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM job_queue
         WHERE status = 'failed'
           AND updated_at < ?`
      )
      .bind(cutoff)
      .first<{ cnt: number }>();
    if (!rows || rows.cnt === 0) return;

    await this.db
      .prepare(
        `DELETE FROM job_queue
         WHERE status = 'failed'
           AND updated_at < ?`
      )
      .bind(cutoff)
      .run();

    logger.info(
      `[heartbeat] cleaned ${rows.cnt} failed job row(s) older than ${STALE_FAILED_HOURS}h`
    );
  }
}

