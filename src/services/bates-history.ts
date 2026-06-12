// Helper for recording every change to a page's Bates
// number. The pipeline must never silently overwrite a
// Bates value — all writes go through here first so we can
// audit how a page ended up with its current stamp.

import { D1Like } from "../db.js";
import { generateId } from "./db.js";

export type BatesHistorySource =
  | "ocr"
  | "bates_extract"
  | "retry"
  | "text_sweep"
  | "inference"
  | "dupe_clear"
  | "contiguity_clear"
  | "bulk_offset_clear"
  | "offset_correct"
  | "manual"
  | "forensic";

export interface BatesHistoryEntry {
  documentId: string;
  pageNumber: number;
  source: BatesHistorySource;
  previousBatesNumber: string | null;
  previousBatesSeq: number | null;
  newBatesNumber: string | null;
  newBatesSeq: number | null;
  confidence?: number | null;
  model?: string | null;
  notes?: string | null;
}

export async function recordBatesChange(
  db: D1Like,
  entry: BatesHistoryEntry
): Promise<void> {
  // Skip no-op changes (same value in and out) unless
  // we want to record the fact that a source looked at it.
  if (
    entry.previousBatesNumber === entry.newBatesNumber &&
    entry.previousBatesSeq === entry.newBatesSeq
  ) {
    return;
  }

  await db
    .prepare(
      `INSERT INTO bates_history
        (id, document_id, page_number, source,
         previous_bates_number, previous_bates_seq,
         new_bates_number, new_bates_seq,
         confidence, model, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      generateId(),
      entry.documentId,
      entry.pageNumber,
      entry.source,
      entry.previousBatesNumber,
      entry.previousBatesSeq,
      entry.newBatesNumber,
      entry.newBatesSeq,
      entry.confidence ?? null,
      entry.model ?? null,
      entry.notes ?? null
    )
    .run();
}

// Fetch prior bates for a page so a caller can record the
// "previous" side of a change when they don't already
// have it in memory.
