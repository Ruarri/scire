// Stage 3: Bates Validation & Cleanup
// Runs after OCR. Checks what OCR found, uses local
// regex for misses, normalizes formats.
// Sets page.pipeline_stage = 'bates_done'

import { logger } from "../../services/logger.js";
import {
  Env,
  BatesExtractMessage,
  DocBatesValidateMessage,
  DocumentRow,
} from "../../types.js";
import {
  extractBatesFromText,
  detectBatesFormat,
  parseBates,
} from "../../services/bates.js";
import { recordBatesChange } from "../../services/bates-history.js";

export async function handleBatesExtract(
  msg: BatesExtractMessage,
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

  // Stage gate
  if (doc.pipeline_stage !== "ocr_done" && !msg.force) {
    logger.info(
      `[bates-extract] ${doc.filename}: OCR not complete (${doc.pipeline_stage}), skipping`
    );
    return;
  }

  // Build format profile from all filenames in the case
  const caseFiles = await env.DB
    .prepare(
      "SELECT filename FROM documents WHERE case_id = ?"
    )
    .bind(doc.case_id)
    .all<{ filename: string }>();
  const profile = detectBatesFormat(
    (caseFiles.results || []).map((f) => f.filename)
  );

  // Every page with OCR'd text is eligible for Bates
  // extraction. A page with empty extracted_text either
  // has no content or OCR failed on it — either way,
  // there's no text for local regex to inspect.
  const pages = await env.DB
    .prepare(
      `SELECT page_number, extracted_text,
              bates_number, bates_seq
       FROM pages
       WHERE document_id = ?
         AND extracted_text IS NOT NULL
         AND LENGTH(extracted_text) > 0
       ORDER BY page_number`
    )
    .bind(msg.documentId)
    .all<{
      page_number: number;
      extracted_text: string;
      bates_number: string | null;
      bates_seq: number | null;
    }>();


  const allPages = pages.results || [];

  let ocrFound = 0;
  let localFound = 0;
  let stillMissing = 0;

  for (const p of allPages) {
    let batesNum = p.bates_number;
    let batesSeq = p.bates_seq;
    let batesPrefix: string | null = null;

    // Normalize any existing Bates from OCR
    if (batesNum) {
      const parsed = parseBates(batesNum);
      if (parsed) {
        batesPrefix = parsed.prefix || null;
        batesNum = parsed.number;
        batesSeq = parsed.seq;
      }
      ocrFound++;
    }

    // If OCR didn't find it, try local regex
    if (!batesNum && p.extracted_text) {
      const local = extractBatesFromText(
        p.extracted_text,
        profile
      );
      if (local) {
        batesNum = local.batesNumber;
        batesSeq = local.batesSeq;
        // Local regex extracts digits only — no prefix
        localFound++;
      } else {
        stillMissing++;
      }
    }

    // Update the page
    const priorNum = p.bates_number;
    const priorSeq = p.bates_seq;

    await env.DB
      .prepare(
        `UPDATE pages
         SET bates_number = ?,
             bates_seq = ?,
             bates_prefix = ?,
             has_bates_number = ?,
             bates_flagged = ?,
             pipeline_stage = 'bates_done',
             updated_at = datetime('now')
         WHERE document_id = ? AND page_number = ?`
      )
      .bind(
        batesNum,
        batesSeq,
        batesPrefix,
        batesNum ? 1 : 0,
        batesNum ? 0 : 1,
        msg.documentId,
        p.page_number
      )
      .run();

    if (batesNum !== priorNum || batesSeq !== priorSeq) {
      await recordBatesChange(env.DB, {
        documentId: msg.documentId,
        pageNumber: p.page_number,
        source: "bates_extract",
        previousBatesNumber: priorNum,
        previousBatesSeq: priorSeq,
        newBatesNumber: batesNum,
        newBatesSeq: batesSeq,
        notes:
          priorNum && !batesNum
            ? "Normalization stripped existing Bates."
            : !priorNum && batesNum
              ? "Local regex on OCR'd text recovered a Bates candidate."
              : "Normalized existing Bates to zero-padded form.",
      });
    }
  }

  // Advance any remaining pages (those with no text, so
  // no Bates extraction ran above) to bates_done.
  await env.DB
    .prepare(
      `UPDATE pages SET pipeline_stage = 'bates_done'
       WHERE document_id = ?
         AND pipeline_stage = 'ocr_done'`
    )
    .bind(msg.documentId)
    .run();

  // Advance document
  await env.DB
    .prepare(
      `UPDATE documents
       SET pipeline_stage = 'bates_done',
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(msg.documentId)
    .run();

  // Queue next stage
  await env.PAGE_QUEUE.send({
    type: "doc_bates_validate",
    documentId: msg.documentId,
  } satisfies DocBatesValidateMessage);

  logger.info(
    `[bates-extract] ${doc.filename}: OCR found ${ocrFound}, local regex found ${localFound}, still missing ${stillMissing}`
  );
}
