// Stage 4: Document Bates Validation
//
// Simple sequential approach:
// 1. Determine the expected offset from filename or
//    longest clean run of pages
// 2. Walk pages 1→N in order. When OCR doesn't match
//    the expected Bates, re-examine that single page
//    with GPT-5.4 using confirmed neighbors as context
// 3. Final quality gate: pass or fail
//
// No segments, no inference, no dupe cascades. Bates is
// sequential — the simplest approach is the most robust.

import { logger } from "../../services/logger.js";
import {
  Env,
  DocBatesValidateMessage,
  CaseBatesValidateMessage,
  DocumentRow,
} from "../../types.js";
import {
  recordBatesChange,
  BatesHistorySource,
} from "../../services/bates-history.js";

type ValidationNote = {
  type:
    | "offset_corrected"
    | "sequential_rescan"
    | "unstamped_page"
    | "no_bates_range";
  pages: number[];
  detail?: string;
};

export async function handleDocBatesValidate(
  msg: DocBatesValidateMessage,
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
  if (
    !["bates_done", "bates_retrying"].includes(
      doc.pipeline_stage
    ) &&
    !msg.force
  ) {
    logger.info(
      `[doc-bates-validate] ${doc.filename}: not ready (${doc.pipeline_stage}), skipping`
    );
    return;
  }

  const pages = await env.DB
    .prepare(
      `SELECT page_number, bates_number, bates_prefix,
              bates_seq
       FROM pages WHERE document_id = ?
       ORDER BY page_number`
    )
    .bind(msg.documentId)
    .all<{
      page_number: number;
      bates_number: string | null;
      bates_prefix: string | null;
      bates_seq: number | null;
    }>();

  const allPages = pages.results || [];
  if (allPages.length === 0) {
    await advanceToValidated(msg.documentId, env);
    return;
  }

  const withBates = allPages.filter(
    (p) => p.bates_seq != null
  );

  // ── Phase 1: Determine expected offset ─────────────

  // Try filename hint. Priority order:
  // 1. Bracketed range: [0500-0502] or [0805]
  // 2. Leading range: "000004 - 000189 ..."
  // 3. 6-digit inline: "ACME 000620"
  // Avoid matching years (2019-2026) or case numbers
  // (2023-6315) as Bates ranges.
  let expectedOffset: number | null = null;
  let offsetSource = "";

  // Try bracketed range first (most explicit)
  const bracketRange = doc.filename.match(
    /\[(\d{4,6})[-–](\d{4,6})\]/
  );
  const bracketSingle = doc.filename.match(
    /\[(\d{4,6})\]/
  );
  if (bracketRange) {
    const fnStart = parseInt(bracketRange[1], 10);
    expectedOffset = fnStart - 1;
    offsetSource = `filename bracket [${bracketRange[1]}-${bracketRange[2]}]`;
  } else if (bracketSingle) {
    const fnStart = parseInt(bracketSingle[1], 10);
    expectedOffset = fnStart - 1;
    offsetSource = `filename bracket [${bracketSingle[1]}]`;
  } else {
    // Try leading digits — but skip 4-digit numbers
    // that look like years (2000-2099) when followed
    // by a case-number pattern (dash + more digits).
    const fnDigits = doc.filename.match(
      /(\d{3,6})\s*[-–]\s*(?:\D.*?)?(\d{3,6})/
    );
    if (fnDigits) {
      const n1 = parseInt(fnDigits[1], 10);
      const isYear = n1 >= 2000 && n1 <= 2099 &&
        fnDigits[1].length === 4;
      if (!isYear) {
        expectedOffset = n1 - 1;
        offsetSource =
          `filename (starts at ${n1})`;
      }
    }
    // Try standalone number (3-6 digits) at start of
    // filename — common pattern: "0150 03.07.24 Search
    // Log.pdf" where 0150 is the starting Bates.
    if (expectedOffset === null) {
      const leading = doc.filename.match(
        /^(\d{3,6})\b/
      );
      if (leading) {
        const n = parseInt(leading[1], 10);
        const isYear =
          n >= 2000 && n <= 2099 &&
          leading[1].length === 4;
        if (!isYear) {
          expectedOffset = n - 1;
          offsetSource =
            `filename leading (${leading[1]})`;
        }
      }
    }
    // Try inline 6-digit number anywhere in filename
    if (expectedOffset === null) {
      const inline6 = doc.filename.match(
        /\b(\d{6})\b/
      );
      if (inline6) {
        const n = parseInt(inline6[1], 10);
        expectedOffset = n - 1;
        offsetSource =
          `filename inline (${inline6[1]})`;
      }
    }
  }

  // If no filename hint, use longest contiguous run
  if (expectedOffset === null && withBates.length > 0) {
    const sorted = [...withBates].sort(
      (a, b) => a.page_number - b.page_number
    );
    let bestOffset = 0;
    let bestLen = 0;
    let curOffset = 0;
    let curLen = 0;
    for (let i = 0; i < sorted.length; i++) {
      const off =
        sorted[i].bates_seq! - sorted[i].page_number;
      const continues =
        i > 0 &&
        sorted[i - 1].bates_seq! -
          sorted[i - 1].page_number === off &&
        sorted[i].page_number ===
          sorted[i - 1].page_number + 1;
      if (continues) {
        curLen++;
      } else {
        curOffset = off;
        curLen = 1;
      }
      if (curLen > bestLen) {
        bestLen = curLen;
        bestOffset = curOffset;
      }
    }
    expectedOffset = bestOffset;
    offsetSource = `longest run (${bestLen} pages)`;
  }

  if (expectedOffset === null) {
    expectedOffset = 0;
    offsetSource = "default";
  }

  // Dominant prefix from pages that have one
  const prefixes = new Map<string, number>();
  for (const p of withBates) {
    const pfx = p.bates_prefix || "";
    prefixes.set(pfx, (prefixes.get(pfx) || 0) + 1);
  }
  let dominantPrefix = "";
  let maxPfxCount = 0;
  for (const [pfx, count] of prefixes) {
    if (count > maxPfxCount) {
      dominantPrefix = pfx;
      maxPfxCount = count;
    }
  }

  logger.info(
    `[doc-bates-validate] ${doc.filename}: offset=${expectedOffset} (${offsetSource}), prefix="${dominantPrefix}", ${withBates.length}/${allPages.length} pages have Bates`
  );

  // ── Load manual overrides ──────────────────────────
  // Pages with a manual override in bates_history are
  // sacrosanct — the operator's judgment is gospel.
  // Never auto-correct a page that was manually set.
  const manualPages = new Set<number>();
  const manualHistory = await env.DB
    .prepare(
      `SELECT DISTINCT page_number FROM bates_history
       WHERE document_id = ? AND source = 'manual'`
    )
    .bind(msg.documentId)
    .all<{ page_number: number }>();
  for (const h of manualHistory.results || []) {
    manualPages.add(h.page_number);
  }

  // ── Phase 2: Sequential walk ───────────────────────
  //
  // Walk every page in order. For each page, check if
  // the OCR value matches the expected Bates. If not,
  // try to correct it. Skip manually overridden pages.

  const notes: ValidationNote[] = [];
  const corrected: number[] = [];
  const rescanned: number[] = [];
  let consecutiveNoBates = 0;
  let maxConsecutiveNoBates = 0;

  for (const page of allPages) {
    const expected = page.page_number + expectedOffset;
    const expectedStr = String(expected).padStart(
      6, "0"
    );

    // Manual overrides are sacrosanct — never touch
    if (manualPages.has(page.page_number)) {
      if (page.bates_seq != null) consecutiveNoBates = 0;
      continue;
    }

    if (page.bates_seq === expected) {
      // Correct — reset the no-bates counter
      consecutiveNoBates = 0;
      continue;
    }

    if (page.bates_seq == null) {
      if (msg.revalidate) {
        // Revalidate pass — retry already had its
        // chance. Fill from offset if confident.
        if (
          offsetSource.startsWith("filename") ||
          offsetSource.includes("longest run")
        ) {
          await correctPage(
            env, msg.documentId, page, expected,
            expectedStr, dominantPrefix, "offset_correct",
            `Missing Bates filled from ${offsetSource}: page ${page.page_number} + offset ${expectedOffset} = ${expectedStr}`
          );
          corrected.push(page.page_number);
          consecutiveNoBates = 0;
        } else {
          consecutiveNoBates++;
          maxConsecutiveNoBates = Math.max(
            maxConsecutiveNoBates, consecutiveNoBates
          );
        }
      } else {
        // First pass — queue retry with GPT-5.4 so it
        // can look at the actual page image. The model
        // may find stamps the local regex missed
        // (different prefix format, faint ink, etc).
        rescanned.push(page.page_number);
        consecutiveNoBates++;
        maxConsecutiveNoBates = Math.max(
          maxConsecutiveNoBates, consecutiveNoBates
        );
      }
      continue;
    }

    // Wrong value — try auto-correction
    consecutiveNoBates = 0;

    // Leading-digit misread? (e.g. 020203 vs 000203)
    const storedStr = String(page.bates_seq);
    const expectedDigits = String(expected);
    if (
      storedStr.length > expectedDigits.length &&
      storedStr.endsWith(expectedDigits)
    ) {
      // Trailing digits match — auto-correct
      await correctPage(
        env, msg.documentId, page, expected,
        expectedStr, dominantPrefix, "offset_correct",
        `Leading-digit misread: "${page.bates_number}" → ${expectedStr} (trailing digits match expected)`
      );
      corrected.push(page.page_number);
      continue;
    }

    // Off by one? (very common — adjacent digit
    // confusion like 7→6, 8→9)
    if (Math.abs(page.bates_seq - expected) <= 2) {
      await correctPage(
        env, msg.documentId, page, expected,
        expectedStr, dominantPrefix, "offset_correct",
        `Off by ${page.bates_seq - expected}: "${page.bates_number}" → ${expectedStr} (within ±2 of expected, likely digit confusion)`
      );
      corrected.push(page.page_number);
      continue;
    }

    // Larger mismatch — queue for sequential rescan
    // with GPT-5.4. For now, correct based on offset
    // if this is a revalidate pass (no more retries).
    if (msg.revalidate) {
      await correctPage(
        env, msg.documentId, page, expected,
        expectedStr, dominantPrefix, "offset_correct",
        `Revalidate: "${page.bates_number}" (seq ${page.bates_seq}) → ${expectedStr} (expected from offset ${expectedOffset})`
      );
      corrected.push(page.page_number);
    } else {
      // First pass: clear and queue retry for this
      // specific page
      await env.DB
        .prepare(
          `UPDATE pages
           SET bates_number = NULL,
               bates_prefix = NULL,
               bates_seq = NULL,
               has_bates_number = 0,
               bates_flagged = 1,
               bates_confidence = 0
           WHERE document_id = ?
             AND page_number = ?`
        )
        .bind(msg.documentId, page.page_number)
        .run();
      await recordBatesChange(env.DB, {
        documentId: msg.documentId,
        pageNumber: page.page_number,
        source: "bulk_offset_clear",
        previousBatesNumber: page.bates_number,
        previousBatesSeq: page.bates_seq,
        newBatesNumber: null,
        newBatesSeq: null,
        notes: `Stored ${page.bates_number} (seq ${page.bates_seq}) doesn't match expected ${expectedStr} (offset ${expectedOffset}); cleared for retry.`,
      });
      rescanned.push(page.page_number);
    }
  }

  if (corrected.length > 0) {
    notes.push({
      type: "offset_corrected",
      pages: corrected,
      detail: `${corrected.length} pages auto-corrected from sequential offset.`,
    });
    logger.info(
      `[doc-bates-validate] ${doc.filename}: auto-corrected ${corrected.length} pages`
    );
  }

  // 20+ consecutive pages with no Bates → probably
  // not a Bates-stamped document
  if (maxConsecutiveNoBates >= 20) {
    notes.push({
      type: "no_bates_range",
      pages: [],
      detail: `${maxConsecutiveNoBates} consecutive pages had no Bates stamp. This file may not be Bates-stamped.`,
    });
    logger.warn(
      `[doc-bates-validate] ${doc.filename}: ${maxConsecutiveNoBates} consecutive unstamped pages — may not be Bates`
    );
  }

  // If first pass and pages need retry, spawn jobs
  if (rescanned.length > 0 && !msg.revalidate) {
    for (const pn of rescanned) {
      await env.PAGE_QUEUE.send({
        type: "bates_retry",
        documentId: msg.documentId,
        pageNumber: pn,
      });
    }

    await env.DB
      .prepare(
        `UPDATE documents
         SET pipeline_stage = 'bates_retrying',
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(msg.documentId)
      .run();

    logger.info(
      `[doc-bates-validate] ${doc.filename}: ${rescanned.length} pages queued for retry`
    );
    return;
  }

  // ── Phase 3: Final quality gate ────────────────────

  await markAllValidated(msg.documentId, env);

  const finalPages = await env.DB
    .prepare(
      `SELECT page_number, bates_seq FROM pages
       WHERE document_id = ?
       ORDER BY page_number`
    )
    .bind(msg.documentId)
    .all<{
      page_number: number;
      bates_seq: number | null;
    }>();

  const final = finalPages.results || [];
  const issues: string[] = [];

  // Check for remaining missing pages
  const missing = final.filter(
    (p) => p.bates_seq == null
  );
  // A missing page is tolerable if its neighbors are
  // in perfect sequence (intentionally unstamped)
  const unstamped: number[] = [];
  const unresolved: number[] = [];
  for (const p of missing) {
    const prev = final
      .filter(
        (f) =>
          f.page_number < p.page_number &&
          f.bates_seq != null
      )
      .pop();
    const next = final.find(
      (f) =>
        f.page_number > p.page_number &&
        f.bates_seq != null
    );
    if (
      prev && next &&
      next.bates_seq! - prev.bates_seq! > 0 &&
      next.bates_seq! - prev.bates_seq! <=
        next.page_number - prev.page_number
    ) {
      unstamped.push(p.page_number);
    } else {
      unresolved.push(p.page_number);
    }
  }

  if (unstamped.length > 0) {
    for (const pn of unstamped) {
      await env.DB
        .prepare(
          `UPDATE pages SET bates_flagged = 1
           WHERE document_id = ? AND page_number = ?`
        )
        .bind(msg.documentId, pn)
        .run();
    }
    notes.push({
      type: "unstamped_page",
      pages: unstamped,
      detail:
        "Bracketing pages are in sequence — accepted as intentionally unstamped.",
    });
  }

  if (unresolved.length > 0) {
    issues.push(
      `${unresolved.length} pages missing Bates: ${unresolved.map((p) => "p" + p).join(", ")}`
    );
  }

  // Check remaining sequence gaps
  const stamped = final
    .filter((p) => p.bates_seq != null)
    .sort((a, b) => a.page_number - b.page_number);
  for (let i = 1; i < stamped.length; i++) {
    const prev = stamped[i - 1];
    const curr = stamped[i];
    const pageGap =
      curr.page_number - prev.page_number;
    const seqGap =
      curr.bates_seq! - prev.bates_seq!;
    if (seqGap === pageGap) continue;
    if (seqGap > 0 && seqGap < pageGap) continue;
    issues.push(
      `gap: p${prev.page_number} (${prev.bates_seq}) → p${curr.page_number} (${curr.bates_seq})`
    );
  }

  const notesJson =
    notes.length > 0 ? JSON.stringify(notes) : null;

  if (issues.length > 0) {
    await env.DB
      .prepare(
        `UPDATE documents
         SET pipeline_stage = 'bates_failed',
             status = 'error',
             error_message = ?,
             validation_notes = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(
        `Bates validation failed: ${issues.join("; ")}`,
        notesJson,
        msg.documentId
      )
      .run();
    logger.warn(
      `[doc-bates-validate] ${doc.filename}: FAILED — ${issues.join("; ")}`
    );
  } else {
    await env.DB
      .prepare(
        `UPDATE documents
         SET validation_notes = ?,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(notesJson, msg.documentId)
      .run();
    await advanceToValidated(msg.documentId, env);
    logger.info(
      `[doc-bates-validate] ${doc.filename}: PASSED${notes.length > 0 ? ` (${notes.map((n) => n.type).join(", ")})` : ""}`
    );
  }
}

// ── Helpers ──────────────────────────────────────────

async function correctPage(
  env: Env,
  documentId: string,
  page: {
    page_number: number;
    bates_number: string | null;
    bates_seq: number | null;
  },
  expectedSeq: number,
  expectedStr: string,
  prefix: string,
  source: BatesHistorySource,
  noteText: string
): Promise<void> {
  await env.DB
    .prepare(
      `UPDATE pages
       SET bates_number = ?,
           bates_seq = ?,
           bates_prefix = ?,
           has_bates_number = 1,
           bates_flagged = 0,
           updated_at = datetime('now')
       WHERE document_id = ? AND page_number = ?`
    )
    .bind(
      expectedStr,
      expectedSeq,
      prefix || null,
      documentId,
      page.page_number
    )
    .run();
  await recordBatesChange(env.DB, {
    documentId,
    pageNumber: page.page_number,
    source,
    previousBatesNumber: page.bates_number,
    previousBatesSeq: page.bates_seq,
    newBatesNumber: expectedStr,
    newBatesSeq: expectedSeq,
    notes: noteText,
  });
}

async function markAllValidated(
  documentId: string,
  env: Env
): Promise<void> {
  await env.DB
    .prepare(
      `UPDATE pages SET pipeline_stage = 'validated'
       WHERE document_id = ?
         AND pipeline_stage != 'validated'`
    )
    .bind(documentId)
    .run();
}

async function advanceToValidated(
  documentId: string,
  env: Env
): Promise<void> {
  await env.DB
    .prepare(
      `UPDATE documents
       SET pipeline_stage = 'bates_validated',
           status = 'completed',
           processed_at = datetime('now'),
           updated_at = datetime('now')
       WHERE id = ?`
    )
    .bind(documentId)
    .run();

  // Check if all docs in this case are validated →
  // trigger case-wide validation
  const doc = await env.DB
    .prepare(
      "SELECT case_id FROM documents WHERE id = ?"
    )
    .bind(documentId)
    .first<{ case_id: string }>();

  if (doc) {
    const pending = await env.DB
      .prepare(
        `SELECT COUNT(*) as cnt FROM documents
         WHERE case_id = ?
           AND pipeline_stage NOT IN
             ('bates_validated', 'ready')
           AND has_bates_range = 1`
      )
      .bind(doc.case_id)
      .first<{ cnt: number }>();

    if (pending && pending.cnt === 0) {
      await env.PAGE_QUEUE.send({
        type: "case_bates_validate",
        caseId: doc.case_id,
      } satisfies CaseBatesValidateMessage);
      logger.info(
        `[doc-bates-validate] All docs validated for case ${doc.case_id} — queued case-wide validation`
      );
    }
  }
}
