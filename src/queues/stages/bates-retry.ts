// Stage 4b: Per-page Bates retry with GPT-5.4
// Spawned by doc-bates-validate for pages missing Bates.
// After completion, checks if all siblings are done and
// re-queues validation for the final quality gate.

import { logger } from "../../services/logger.js";
import {
  Env,
  BatesRetryMessage,
  DocBatesValidateMessage,
  DocumentRow,
} from "../../types.js";
import { GoogleDriveService } from "../../services/google-drive.js";
import {
  OpenAIService,
  MODEL_BATES_RETRY,
} from "../../services/openai.js";
import {
  ensurePdfOnDisk,
  extractPdfPages,
  pdfToBase64,
} from "../../services/pdf.js";
import { recordBatesChange } from "../../services/bates-history.js";

export async function handleBatesRetry(
  msg: BatesRetryMessage,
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

  const pn = msg.pageNumber;

  // Get surrounding Bates context — restricted to pages
  // IMMEDIATELY ADJACENT by page number. Previously we
  // took the 5 nearest stamped pages, which for a doc with
  // lots of missing Bates in a row meant "nearest" could
  // be 40+ pages away in a completely different section
  // or sub-range. The model then fabricated a
  // sequence-fitting number instead of reading what's
  // actually on the page.
  //
  // Hard window of ±5 page numbers. If the only available
  // context is that far or farther, we pass no context at
  // all — the model should just read the stamp.
  const LOCAL_WINDOW = 5;
  const known = await env.DB
    .prepare(
      `SELECT page_number, bates_number FROM pages
       WHERE document_id = ?
         AND bates_number IS NOT NULL
         AND bates_number != ''
         AND page_number BETWEEN ? AND ?
       ORDER BY page_number`
    )
    .bind(msg.documentId, pn - LOCAL_WINDOW, pn + LOCAL_WINDOW)
    .all<{
      page_number: number;
      bates_number: string;
    }>();

  const knownBates = known.results || [];
  const before = knownBates
    .filter((b) => b.page_number < pn)
    .map((b) => ({
      page: b.page_number,
      bates: b.bates_number,
    }));
  const after = knownBates
    .filter((b) => b.page_number > pn)
    .map((b) => ({
      page: b.page_number,
      bates: b.bates_number,
    }));

  try {
    const drive = new GoogleDriveService(env);
    const openai = new OpenAIService(
      env.OPENAI_API_KEY
    );

    // Download once per doc → disk cache, then slice via
    // qpdf. Uses <10 MB regardless of source file size.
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
      pn,
      pn
    );
    const base64 = pdfToBase64(extracted);

    if (base64.length < 2 * 1024) {
      logger.info(
        `[bates-retry] ${doc.filename} p${pn}: failed extraction, skipping`
      );
    } else {
      const result =
        await openai.retryBatesExtraction(
          base64,
          pn,
          { before, after }
        );

      if (result.batesNumber) {
        // Normalize: extract prefix, zero-pad number
        let batesNum = result.batesNumber;
        let batesSeq = result.batesSeq;
        // retryBatesExtraction already returns
        // batesPrefix, but also parse from batesNumber
        // in case prefix is embedded there.
        let batesPrefix = result.batesPrefix || null;
        const numMatch = batesNum.match(
          /^(.*?)(\d{4,6})\s*$/
        );
        if (numMatch) {
          if (!batesPrefix && numMatch[1].trim()) {
            batesPrefix = numMatch[1].trim();
          }
          batesNum = numMatch[2].padStart(6, "0");
          batesSeq = parseInt(numMatch[2], 10);
        }

        const prior = await env.DB
          .prepare(
            `SELECT bates_number, bates_seq FROM pages
             WHERE document_id = ? AND page_number = ?`
          )
          .bind(msg.documentId, pn)
          .first<{
            bates_number: string | null;
            bates_seq: number | null;
          }>();

        await env.DB
          .prepare(
            `UPDATE pages
             SET bates_number = ?,
                 bates_seq = ?,
                 bates_prefix = ?,
                 has_bates_number = 1,
                 bates_flagged = 0,
                 updated_at = datetime('now')
             WHERE document_id = ?
               AND page_number = ?`
          )
          .bind(
            batesNum,
            batesSeq,
            batesPrefix,
            msg.documentId,
            pn
          )
          .run();

        await recordBatesChange(env.DB, {
          documentId: msg.documentId,
          pageNumber: pn,
          source: "retry",
          previousBatesNumber:
            prior?.bates_number ?? null,
          previousBatesSeq: prior?.bates_seq ?? null,
          newBatesNumber: batesNum,
          newBatesSeq: batesSeq,
          model: MODEL_BATES_RETRY,
          notes: `Retry context: before ${JSON.stringify(before)}; after ${JSON.stringify(after)}.`,
        });

        logger.info(
          `[bates-retry] ${doc.filename} p${pn}: found ${batesNum}`
        );
      } else {
        logger.info(
          `[bates-retry] ${doc.filename} p${pn}: not found`
        );
      }
    }
  } catch (err) {
    logger.warn(
      `[bates-retry] ${doc.filename} p${pn}: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // Check if all sibling retry jobs for this document
  // are done. If so, re-queue validation for final check.
  const siblings = await env.DB
    .prepare(
      `SELECT COUNT(*) as cnt FROM job_queue
       WHERE status IN ('pending', 'processing')
         AND payload LIKE '%"bates_retry"%'
         AND payload LIKE ?`
    )
    .bind(`%${msg.documentId}%`)
    .first<{ cnt: number }>();

  if (siblings && siblings.cnt <= 1) {
    // This is the last one (or only one) — re-validate
    await env.PAGE_QUEUE.send({
      type: "doc_bates_validate",
      documentId: msg.documentId,
      revalidate: true,
      force: true,
    } satisfies DocBatesValidateMessage);

    logger.info(
      `[bates-retry] ${doc.filename}: all retries done, re-queuing validation`
    );
  }
}
