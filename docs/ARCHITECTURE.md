# Scire Processing Architecture

## Staged Pipeline

Processing is split into discrete stages with quality gates between them. Each stage's output is the verified input for the next. No downstream processing happens on unreliable data.

```
Stage 1: Ingest     -> Sync from Drive, download PDFs, detect Bates format from filenames
Stage 2: OCR+Bates  -> GPT-5.4-mini extracts text AND Bates in one pass (local regex fallback)
Stage 3: Normalize  -> Validate/normalize Bates from OCR, local regex for misses
Stage 4: Validate   -> Per-document sequence check, contiguity, GPT-5.4 retry for gaps
Stage 5: Canonical  -> Case-wide cross-document dedup, canonical page marking
Stage 6: Timeline   -> Near-verbatim Timeline of Evidence from canonical pages only
```

## Pipeline Stage Tracking

### Pages: `pipeline_stage` column
- `pending` — page record created, awaiting OCR
- `ocr_done` — text extracted, confidence scored
- `bates_done` — Bates number extracted (or confirmed absent)
- `validated` — Bates validated against document sequence
- `canonical` — canonical copy identified for case-level use

### Documents: `pipeline_stage` column
- `pending` — document record created
- `ingested` — PDF downloaded, pages created, OCR batches queued
- `ocr_done` — all pages have text extracted
- `bates_done` — Bates extraction complete for all pages
- `bates_validated` — document-level Bates validation passed
- `ready` — case-level validation passed, eligible for timeline

### Cases: `bates_validation_status` column
- `pending` — awaiting validation
- `running` — validation in progress
- `passed` — all documents validated, canonical pages marked

## Stage Details

### Stage 1: Ingest (`handleDocument` in handlers.ts)

Triggered by sync. Downloads the source file from Google Drive, counts pages with qpdf, creates page records, queues OCR batch jobs.

- Sets `document.pipeline_stage = 'ingested'`
- Normal files: batches of 10 pages
- Files over 50MB: batches of 2 pages
- **Plain-text documents** (`text/plain`) skip OCR entirely: the file body becomes the single page's text and the Bates is read from a `BATES …:` header line or the filename, then the doc goes straight to Bates normalization.

### Stage 1.5: Bates Format Detection (in `handleDocument`)

Before queuing OCR jobs, `handleDocument` collects all filenames in the case and runs `detectBatesFormat()` (in `src/services/bates.ts`). This analyzes filename patterns to determine known example numbers and a human-readable format description for the OCR prompt, passed to every OCR job as `batesFormatDescription`.

Bates values themselves are parsed by `parseBates()`, which handles bare numbers, word prefixes (`D 000416`, `CONFIDENTIAL 004160`), and alpha prefixes with dash/underscore separators and variable digit widths (`VRG-0000002`, `DEF_XYZ_0353`).

### Stage 2: OCR + Bates (`handleOcr` in stages/ocr.ts)

Text AND Bates extraction in one pass. Each batch sends pages to GPT-5.4-mini with:
- Text extraction instructions (verbatim, preserving typos and shorthand)
- OCR confidence (0.0 to 1.0)
- Blank page detection
- **Bates extraction instructions** with the case-specific format profile

If the model doesn't return a Bates number, a local regex fallback (`extractBatesFromText` in `src/services/bates.ts`) checks the first/last lines of the extracted text for 6-digit standalone numbers.

Quality controls:
- Pages under 2KB after page extraction are marked as failed/blank (the rasteriser lost the image)
- Pages exceeding OpenAI's 50MB file limit are split into individual page jobs
- Pages with OCR confidence < 0.5 are automatically re-queued with GPT-5.4 (full model)
- Bates numbers are normalized: the prefix is separated from the number and the number is zero-padded (≥6 digits, preserving wider productions)

When all pages reach `ocr_done`, sets `document.pipeline_stage = 'ocr_done'` and queues Stage 3.

### Stage 3: Bates Normalize (`handleBatesExtract` in stages/bates-extract.ts)

Runs once per document after all OCR is complete. Local validation — no API calls.

1. Loads Bates format profile from case filenames
2. For pages with Bates from OCR: normalizes (strips prefixes, zero-pads to 6 digits)
3. For pages missing Bates: runs local regex (`extractBatesFromText` in `src/services/bates.ts`) on first/last lines of extracted text, preferring candidates near the known range
4. Also checks "blank" pages that have text — catches pages with a Bates stamp but empty content

Sets `page.pipeline_stage = 'bates_done'`, then queues Stage 4.

### Stage 4: Document Bates Validation (`handleDocBatesValidate` in stages/doc-bates-validate.ts)

Per-document sequence analysis:
1. Extracts expected Bates range from filename if present (e.g. `0210 - 0215 SHIFT LOG.pdf` -> range 000210-000215). Uses this as a strong hint for the dominant offset.
2. Finds the dominant offset (`bates_seq - page_number`) and prefix, preferring the filename hint when available
3. **Contiguity check**: verifies Bates numbers are sequential (increment by 1 per page). Non-sequential numbers are cleared — this catches cases where the model picked up page numbers or other content numbers instead of the actual Bates stamp.
4. Scores each remaining Bates number's confidence based on sequence fit and prefix match
5. Resolves intra-document duplicates (same Bates on multiple pages) by keeping the best sequence fit
6. Retries missing Bates inline with GPT-5.4 (sends the actual PDF page with surrounding Bates context)

When complete, sets `document.pipeline_stage = 'bates_validated'`. When ALL documents in the case reach this stage, automatically queues Stage 5.

### Stage 5: Case Bates Validation (`handleCaseBatesValidate` in stages/case-bates-validate.ts)

Cross-document deduplication and canonical page marking:

1. Groups all pages by full Bates identity (prefix + number) across all documents — so two productions sharing a numeric range (e.g. `VRG-0000002` and `HBG-0000002`) are not mistaken for duplicates
2. For unique Bates (only one copy): marked `is_canonical = 1`, reason `'unique'`
3. For duplicates (same Bates in multiple documents):
   - Compares extracted text content between copies
   - If content is similar (>70% length ratio): marks the copy from the **shortest document** as canonical (reason `'shortest_doc'`), others as `'duplicate'`
   - If content differs significantly: flags ALL copies for review (reason `'review: content mismatch across ...'`)
4. Pages without Bates numbers: marked non-canonical (reason `'no_bates'`)

Sets all documents to `pipeline_stage = 'ready'`.

### Stage 6: Timeline

Two timeline products, both reading only from canonical pages:

**Per-document events** (`handleTimeline`): Claude Sonnet extracts structured events from each document's pages. Also generates a markdown document summary. Events power the event tags shown on the file list.

**Case-level Timeline of Evidence** (`handleCaseTimeline`): Generated on demand. Claude Sonnet reads raw page text and extracts near-verbatim entries following the legal Timeline of Evidence format. Documents processed in ascending page-count order. Each generation is versioned.

## Job Queue

### Priority Ordering (highest first)
1. `sync` — list Google Drive folder
2. `document` — download PDF, create pages
3. `case_bates_validate` — case-wide canonical marking
4. `doc_bates_validate` — per-document sequence analysis
5. `bates_extract` — text-based Bates extraction
6. `timeline`, `case_timeline` — event/timeline extraction
7. `summary` — document summaries
8. `notification` — email alerts
9. `ocr` — bulk OCR work (lowest priority so stage-advancement jobs run first)

### Concurrency
- Worker pool size is `JOB_CONCURRENCY` (default 50; re-read from the `job_concurrency` setting every ~5s, so it's tunable at runtime with no redeploy), polling every 3 seconds
- On server restart: orphaned `processing` jobs reset to `pending`

### Stage Gating
Each handler checks preconditions before running. If the previous stage isn't complete, the handler returns without error. The job completes successfully but does no work — it will be re-triggered when the precondition is met.

## File Structure

```
src/queues/
  handlers.ts              — dispatch + sync, document, timeline, summary, notification handlers
  stages/
    ocr.ts                 — Stage 2: text extraction
    bates-extract.ts       — Stage 3: text-based Bates extraction
    doc-bates-validate.ts  — Stage 4: per-document validation + retry
    case-bates-validate.ts — Stage 5: cross-document canonical marking

src/services/
  openai.ts    — extractText (OCR+Bates), retryBatesExtraction (GPT-5.4 image retry)
  bates.ts     — detectBatesFormat, parseBates/formatBates, extractBatesFromText, batesFromTextDocument
  claude.ts    — extractTimeline, buildTimelineFromPages, generateSummary, mergeTimelineEvents
  google-drive.ts — Drive API client
  pdf.ts       — qpdf utilities (page count, page extraction, decryption)
  logger.ts    — console + DB logging

src/routes/
  ui.ts        — server-rendered HTML pages
  api.ts       — REST API endpoints
```

## Design Decisions

- **`pipeline_stage` is separate from `status`.** `status` tracks the current operation's pass/fail; `pipeline_stage` tracks progress through the pipeline. A page can be `status='error'` (Bates extraction failed) yet `pipeline_stage='ocr_done'` (OCR succeeded).
- **Bates extraction is a text-only step.** After OCR the page text is in the DB, and Bates numbers are text — so normalization runs locally with no extra model call. Cheaper and faster; the model is only re-invoked (on the page image) for genuine misses.
- **Retry is merged into validation.** Rather than separate retry jobs, retries run inline during document validation so a definitive pass/fail is reached in one step.
- **Case validation waits for every document.** Cross-document dedup needs the full picture — a late-arriving document could change which copy of a page is canonical.
- **Canonical = the copy from the shortest document.** When the same Bates appears in multiple files, the shortest document is the "real" source (a 4-page complaint, not a 998-page compilation that quotes it). Timeline extraction reads only canonical pages, so no dedup logic is needed downstream.
