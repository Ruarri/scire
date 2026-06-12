// Stage 2: OCR + Bates extraction in one pass
// Sets page.pipeline_stage = 'ocr_done'
// Low-confidence pages re-queued with GPT-5.4

import { logger } from "../../services/logger.js";
import {
  Env,
  OcrMessage,
  BatesExtractMessage,
  DocumentRow,
} from "../../types.js";
import { GoogleDriveService } from "../../services/google-drive.js";
import { OpenAIService } from "../../services/openai.js";
import {
  extractBatesFromText,
  parseBates,
} from "../../services/bates.js";
import { recordBatesChange } from "../../services/bates-history.js";
import {
  ensurePdfOnDisk,
  extractPdfPages,
  evictPdfFromDisk,
  pdfToBase64,
} from "../../services/pdf.js";

export async function handleOcr(
  msg: OcrMessage,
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

  const model = msg.model || "gpt-5.4-mini";

  // Idempotent: skip if already done
  if (!msg.force) {
    const done = await env.DB
      .prepare(
        `SELECT COUNT(*) as cnt FROM pages
         WHERE document_id = ?
           AND page_number BETWEEN ? AND ?
           AND pipeline_stage != 'pending'`
      )
      .bind(msg.documentId, msg.startPage, msg.endPage)
      .first<{ cnt: number }>();

    if (
      done &&
      done.cnt === msg.endPage - msg.startPage + 1
    ) {
      await checkOcrComplete(msg.documentId, env);
      return;
    }
  }

  const drive = new GoogleDriveService(env);
  const openai = new OpenAIService(env.OPENAI_API_KEY);

  let pdfBase64: string;
  if (
    doc.mime_type === "image/jpeg" ||
    doc.mime_type === "image/png" ||
    doc.mime_type === "image/tiff"
  ) {
    const imageBytes = await drive.downloadFile(
      doc.google_drive_file_id
    );
    pdfBase64 = pdfToBase64(imageBytes);
  } else {
    // Download the PDF once per doc → disk cache. Slicing
    // via qpdf uses <10 MB of RAM regardless of file size
    // — no pdf-lib parse, no multi-GB V8 heap.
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
    const extracted = await extractPdfPages(
      pdfPath,
      msg.startPage,
      msg.endPage
    );
    pdfBase64 = pdfToBase64(extracted);
  }

  // Failed extraction check — pdf-lib gave us a tiny PDF
  // for this page (usually means the source page is
  // malformed or empty). Mark the page with empty text and
  // zero confidence so downstream can see the OCR failed
  // to get anything meaningful; don't loop.
  const MIN_PAGE_SIZE = 2 * 1024;
  if (
    msg.startPage === msg.endPage &&
    pdfBase64.length < MIN_PAGE_SIZE
  ) {
    logger.warn(
      `[ocr] Page ${msg.startPage} of ${doc.filename} — PDF extraction produced ${pdfBase64.length}B, too small to OCR; marking empty`
    );
    await env.DB
      .prepare(
        `UPDATE pages
         SET extracted_text = '',
             ocr_confidence = 0,
             pipeline_stage = 'ocr_done',
             ocr_model = ?, status = 'completed',
             updated_at = datetime('now')
         WHERE document_id = ? AND page_number = ?`
      )
      .bind(model, msg.documentId, msg.startPage)
      .run();
    await checkOcrComplete(msg.documentId, env);
    return;
  }

  // Oversized — split into individual pages
  const MAX_BASE64_SIZE = 37 * 1024 * 1024;
  if (
    pdfBase64.length > MAX_BASE64_SIZE &&
    msg.startPage !== msg.endPage
  ) {
    logger.info(
      `[ocr] Batch too large, splitting ${msg.startPage}-${msg.endPage} of ${doc.filename}`
    );
    for (
      let pn = msg.startPage;
      pn <= msg.endPage;
      pn++
    ) {
      await env.PAGE_QUEUE.send({
        type: "ocr",
        documentId: msg.documentId,
        startPage: pn,
        endPage: pn,
        model: msg.model,
        force: msg.force,
      } satisfies OcrMessage);
    }
    return;
  }

  const results = await openai.extractText(
    pdfBase64,
    msg.startPage,
    msg.endPage,
    model,
    msg.batesFormatDescription
  );

  for (const r of results) {
    // If model didn't find Bates, try local regex
    let batesNum = r.batesNumber;
    let batesSeq = r.batesSeq;
    let batesPrefix: string | null = null;
    if (!batesNum && r.extractedText) {
      const local = extractBatesFromText(
        r.extractedText,
        null
      );
      if (local) {
        batesNum = local.batesNumber;
        batesSeq = local.batesSeq;
      }
    }

    // Normalize: extract prefix, keep 6-digit number
    if (batesNum) {
      const parsed = parseBates(batesNum);
      if (parsed) {
        batesPrefix = parsed.prefix || null;
        batesNum = parsed.number;
        batesSeq = parsed.seq;
      }
    }

    // Fetch prior bates so we can log the change
    const prior = await env.DB
      .prepare(
        `SELECT bates_number, bates_seq FROM pages
         WHERE document_id = ? AND page_number = ?`
      )
      .bind(msg.documentId, r.pageNumber)
      .first<{
        bates_number: string | null;
        bates_seq: number | null;
      }>();

    // Retry writes are sticky. If the most recent
    // bates_history entry for this page is a successful
    // retry (gpt-5.4 re-read with local context), trust
    // it over a fresh mini OCR pass — mini's original
    // misread is exactly what triggered the retry in the
    // first place, and re-running mini would just
    // overwrite the correction. A late-arriving OCR job
    // (stale queue entry, auto-upgrade straggler) should
    // not clobber a retry result.
    const lastAuthWrite = await env.DB
      .prepare(
        `SELECT source, new_bates_number, new_bates_seq
         FROM bates_history
         WHERE document_id = ? AND page_number = ?
         ORDER BY created_at DESC LIMIT 1`
      )
      .bind(msg.documentId, r.pageNumber)
      .first<{
        source: string;
        new_bates_number: string | null;
        new_bates_seq: number | null;
      }>();

    const retryWasLast =
      lastAuthWrite?.source === "retry" &&
      lastAuthWrite.new_bates_number != null;

    if (retryWasLast) {
      batesNum = lastAuthWrite!.new_bates_number;
      batesSeq = lastAuthWrite!.new_bates_seq;
    }

    await env.DB
      .prepare(
        `UPDATE pages
         SET extracted_text = ?,
             ocr_confidence = ?,
             ocr_model = ?,
             bates_number = ?,
             bates_seq = ?,
             bates_prefix = ?,
             has_bates_number = ?,
             pipeline_stage = 'ocr_done',
             status = 'completed',
             error_message = NULL,
             updated_at = datetime('now')
         WHERE document_id = ? AND page_number = ?`
      )
      .bind(
        r.extractedText,
        r.ocrConfidence,
        model,
        batesNum,
        batesSeq,
        batesPrefix,
        batesNum ? 1 : 0,
        msg.documentId,
        r.pageNumber
      )
      .run();

    // Only record a Bates change if we actually wrote a
    // new value. When retry was sticky we kept the prior
    // (retry-authoritative) value; no need to log a no-op
    // entry that would clutter the history.
    const batesDidChange =
      batesNum !== (prior?.bates_number ?? null) ||
      batesSeq !== (prior?.bates_seq ?? null);
    if (batesDidChange) {
      await recordBatesChange(env.DB, {
        documentId: msg.documentId,
        pageNumber: r.pageNumber,
        source:
          !r.batesNumber && batesNum
            ? "bates_extract"
            : "ocr",
        previousBatesNumber: prior?.bates_number ?? null,
        previousBatesSeq: prior?.bates_seq ?? null,
        newBatesNumber: batesNum,
        newBatesSeq: batesSeq,
        confidence: r.ocrConfidence,
        model,
        notes: !r.batesNumber && batesNum
          ? "OCR model returned null; local regex on OCR'd text recovered a Bates candidate."
          : undefined,
      });
    } else if (retryWasLast && r.batesNumber && r.batesNumber !== batesNum) {
      // Retry wrote an authoritative value; the fresh OCR
      // returned something different. Keep the retry's
      // value but log the disagreement so we can audit
      // whether our stickiness rule is right.
      await recordBatesChange(env.DB, {
        documentId: msg.documentId,
        pageNumber: r.pageNumber,
        source: "ocr",
        previousBatesNumber: prior?.bates_number ?? null,
        previousBatesSeq: prior?.bates_seq ?? null,
        newBatesNumber: batesNum,
        newBatesSeq: batesSeq,
        confidence: r.ocrConfidence,
        model,
        notes: `OCR read "${r.batesNumber}" but retry had already written "${batesNum}"; retry preserved.`,
      });
    }

    // Re-queue low confidence with better model, one page
    // at a time. Only upgrades from mini → full; skips if
    // already on the full model to avoid loops.
    if (
      r.ocrConfidence < 0.5 &&
      model === "gpt-5.4-mini"
    ) {
      await env.PAGE_QUEUE.send({
        type: "ocr",
        documentId: msg.documentId,
        startPage: r.pageNumber,
        endPage: r.pageNumber,
        model: "gpt-5.4",
        force: true,
      } satisfies OcrMessage);
    }
  }

  logger.info(
    `[ocr] ${doc.filename} pp ${msg.startPage}-${msg.endPage} (${model})`
  );

  await checkOcrComplete(msg.documentId, env);
}

async function checkOcrComplete(
  documentId: string,
  env: Env
): Promise<void> {
  const stats = await env.DB
    .prepare(
      `SELECT COUNT(*) as total,
              SUM(CASE WHEN pipeline_stage != 'pending'
                THEN 1 ELSE 0 END) as done
       FROM pages WHERE document_id = ?`
    )
    .bind(documentId)
    .first<{ total: number; done: number }>();

  if (!stats || stats.done < stats.total) return;

  const doc = await env.DB
    .prepare(
      "SELECT pipeline_stage FROM documents WHERE id = ?"
    )
    .bind(documentId)
    .first<{ pipeline_stage: string }>();

  if (
    doc &&
    doc.pipeline_stage !== "pending" &&
    doc.pipeline_stage !== "ingested"
  ) {
    return; // Already advanced
  }

  await env.DB
    .prepare(
      `UPDATE documents
       SET pipeline_stage = 'ocr_done',
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(documentId)
    .run();

  // All OCR for this doc is done — delete the cached PDF
  // from disk. Subsequent stages (bates-extract,
  // bates-retry) only need page text from the DB or small
  // single-page PDFs, not the whole source file.
  evictPdfFromDisk(documentId);

  await env.PAGE_QUEUE.send({
    type: "bates_extract",
    documentId,
  } satisfies BatesExtractMessage);

  logger.info(
    `[pipeline] ${documentId}: OCR complete, queuing Bates extraction`
  );
}
