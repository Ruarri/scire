# Queue Fix Runbook

Operational guide for recovering from stuck states in the scire-demo ingest pipeline. Hand this to whoever is on-call when documents stop processing.

> **Do NOT full-reprocess documents unless OCR text itself is wrong.**
> Full reprocess (`/api/documents/:id/reprocess`) wipes all OCR text
> and re-runs from scratch. A large file (1,000+ pages) takes hours
> to re-OCR — the document is unavailable the entire time. For
> Bates-only issues (misreads, sequence gaps, validation failures),
> queue `doc_bates_validate` with `revalidate: true` instead. The
> `offset_correct` logic auto-fixes leading-digit OCR misreads in
> seconds without re-running OCR.

---

## How the pipeline works (quick mental model)

Documents flow through these stages (column: `documents.pipeline_stage`):

```
pending → ingested → ocr_done → bates_validated → ready
```

Pages flow through their own stages (column: `pages.pipeline_stage`):

```
pending → ocr_done → bates_done → validated → canonical
```

Jobs live in the `job_queue` table with `status` in `{pending, processing, completed, failed}`. A single `JobProcessor` polls every 3 seconds and runs up to 50 concurrent jobs (`JOB_CONCURRENCY` env var).

A **Heartbeat** service runs every 120 seconds (`HEARTBEAT_INTERVAL_SEC` env var) and performs self-healing. Most stuck conditions resolve themselves within 2 minutes — always check if the heartbeat is running before intervening manually.

**Where to look:**
- UI: `/queue` — shows active/failed jobs and app logs
- Heartbeat code: `src/services/heartbeat.ts`
- Queue code: `src/queue.ts`
- Stage handlers: `src/queues/handlers.ts` and `src/queues/stages/`

---

## First response checklist

Before diving into specific patterns, run through this:

1. **Is the server running?** Check the host process and recent app logs.
2. **Is the heartbeat running?** Logs should show `[heartbeat] memory:` every 2 minutes. If not, `HEARTBEAT_INTERVAL_SEC` is probably set to `0` or the process crashed.
3. **Is anything actively processing?** Open `/queue` — look for jobs with status `processing`. If yes, wait a couple of minutes before intervening.
4. **How recent is the stuck-ness?** A job "processing" for <15 minutes is probably fine. After 15 minutes the heartbeat resets it automatically.
5. **Check logs for the failing stage.** Query `app_log` filtered by `level = 'error'` or look at `/queue` logs pane.

---

## Failure patterns

### Pattern A — Jobs stuck in `processing` forever

**Symptoms**
- `/queue` shows jobs in `processing` state that haven't updated in 15+ minutes.
- No progress, no error message.

**Why it happens**
- Handler crashed mid-execution (network hang on Google Drive, OOM, etc.).
- Server was killed while a job was in-flight and didn't reset on startup.

**Fix**
The heartbeat auto-resets these after 15 minutes (`resetOrphanProcessingJobs`, `heartbeat.ts:101-135`). If you need to force it immediately:

```sql
UPDATE job_queue
SET status = 'pending', updated_at = datetime('now')
WHERE status = 'processing'
  AND (julianday('now') - julianday(updated_at)) * 1440 > 15;
```

---

### Pattern B — OCR pages stuck at `pending` (never queued)

**Symptoms**
- A document has `pipeline_stage = 'ingested'` but its pages are all `pipeline_stage = 'pending'`.
- No active `ocr` jobs for the document.

**Why it happens**
- The document handler created page rows but crashed before queuing the OCR jobs.

**Fix**
Heartbeat auto-recovers (`requeueOrphanOcrPages`, `heartbeat.ts:137-179`). To force immediately, the cleanest option is to reprocess the whole document:

```
POST /api/documents/:id/reprocess
```

This resets pages and requeues the document from the start.

---

### Pattern C — Document stuck at `ingested` even though OCR finished

**Symptoms**
- `documents.pipeline_stage = 'ingested'`
- All of its pages are at `ocr_done` or later
- No pending OCR jobs, no `bates_extract` job queued

**Why it happens**
- Last OCR batch completed but the stage-advance logic crashed before queuing `bates_extract`.

**Fix**
Heartbeat handles this (`advanceStuckOcrDoneDocs`, `heartbeat.ts:181-227`) — advances the doc to `ocr_done` and queues the `bates_extract` job. If you need to force it:

```sql
-- Advance the document
UPDATE documents
SET pipeline_stage = 'ocr_done', updated_at = datetime('now')
WHERE id = '<document-id>';

-- Queue bates extract (replace payload fields as needed)
INSERT INTO job_queue (id, queue, payload, status, attempts, max_retries, created_at, updated_at)
VALUES (
  lower(hex(randomblob(16))),
  'bates_extract',
  json_object('documentId', '<document-id>'),
  'pending', 0, 3,
  datetime('now'), datetime('now')
);
```

---

### Pattern D — Case validation never reaches `passed`

**Symptoms**
- All documents in the case show `pipeline_stage = 'bates_validated'`
- But `cases.bates_validation_status` is still `pending` or `running`
- No `case_bates_validate` jobs in the queue

**Why it happens**
- Someone used `/api/documents/:id/override-bates` or `/api/documents/:id/accept-bates` to manually fix documents. These shortcut-advance individual docs but don't automatically re-run case-level validation.
- Bug fix in `a2a0faf` added heartbeat check 4 to detect this.

**Fix**
Heartbeat auto-queues `case_bates_validate` within 120s (`triggerPendingCaseBatesValidate`, `heartbeat.ts:229-285`). If you need to force it, queue one directly:

```sql
INSERT INTO job_queue (id, queue, payload, status, attempts, max_retries, created_at, updated_at)
VALUES (
  lower(hex(randomblob(16))),
  'case_bates_validate',
  json_object('caseId', '<case-id>'),
  'pending', 0, 3,
  datetime('now'), datetime('now')
);
```

---

### Pattern E — Documents stuck in `error` status after a code fix was deployed

**Symptoms**
- `documents.status = 'error'` with a real error message (not just "completed with warnings").
- Pipeline is now fixed, but these documents are not being retried.

**Why it happens**
- Pre-fix failures were persisted as `status = 'error'`. The queue processor only retries jobs, not errored documents.

**Fix**
Heartbeat auto-retries small errored documents (`retryErroredDocuments`, `heartbeat.ts:287-397`):
- Only files **< 200 MB**
- Only if **attempts < 3**

**Large files (>200 MB)** are logged as `[heartbeat] needs attention: filename.pdf (XXX MB, ...) — error message` and NOT auto-retried. These need manual intervention:

```
POST /api/documents/:id/reprocess
```

If the file is genuinely too big, skip it or split it before reprocessing.

---

### Pattern F — Empty pages in "completed" documents (search returns nothing)

**Symptoms**
- Document shows `status = 'completed'`, `pipeline_stage = 'ready'`.
- Search returns no hits for content that should be in the doc.
- `pages.extracted_text` is NULL or empty for some pages.

**Why it happens**
- Document was advanced to `ready` (manually or via heartbeat stage advancement) without every page going through OCR.
- Often happens after an OOM or partial OCR batch failure.

**Fix**
Heartbeat auto-recovers (`rescueEmptyPages`, `heartbeat.ts:399-449`). To force for a specific case:

```
POST /api/cases/:caseId/reprocess-empty-pages
```

Response lists which docs/pages got requeued.

---

### Pattern G — Bates numbers are wrong or have gaps

> **Before anything else: open the actual PDF.** Debugging from the OCR
> text alone is how you end up chasing a hallucinated Bates number that
> isn't printed on the page at all. The PDF cache lives at
> `$DATA_DIR/pdf-cache/{docId}.pdf` (locally: `$TMPDIR/pdf-cache/...`).
> If evicted, re-download via any route that triggers it or `curl` the
> doc's Drive URL. Then look at the page the validator flagged **and
> the one before/after it** before deciding between `accept-bates` and
> `override-bates`.

**Symptoms**
- Pages show Bates numbers that skip or don't match what's printed on the page.
- Case validation fails or flags many pages.
- A user's previous manual override seems to have been wiped out.
- Heartbeat log shows `[heartbeat] needs attention: <filename> (X MB, bates_failed) — Bates validation failed: ...` every 2 minutes.

**Why it happens**
- OCR misread one or two pages, leaving a small gap in the sequence.
- Majority-vote offset logic picked the wrong anchor.
- Filename hint (e.g. `0723-1322` in the filename) was misparsed or ignored.
- A page is intentionally blank/unstamped but confuses the downstream offset math for later pages.
- Earlier bug (fixed in `882f5e8`, "Make Bates retries sticky") allowed OCR to overwrite manual overrides. Shouldn't happen now, but if you see it, grab the `bates_history` trail.

**Fix**

1. **Inspect the Bates history for the document:**
   ```
   GET /api/documents/:id/bates-history
   ```
   This shows who set each value, when, and from what source (ocr, retry, manual, filename, inference, dupe_clear, bulk_offset_clear, contiguity_clear).

2. **Decide between override and accept:**
   - **`override-bates`** — force specific Bates values. Use this when OCR was wrong and you know the correct values (e.g. from the filename range).
   - **`accept-bates`** — accept the current Bates values as-is, bypass validation. Use this when the current values look right to a human reviewer but don't pass automated contiguity checks (e.g. genuine gap in the source material, filename range is off by one, doc contains intentionally unstamped separator pages).

3. **Override with the correct range:**
   ```
   POST /api/documents/:id/override-bates
   Body: { "startBates": 723 }                      # single range: pages 1..end
   Body: { "segments": [                             # multi-range: skip pages or segment by sub-range
     {"startPage": 1,  "endPage": 57, "startBates": 79},
     {"startPage": 59, "endPage": 73, "startBates": 136}
   ]}
   ```

4. **Re-run case validation** (via the heartbeat, or see Pattern D).

5. **Regenerate the timeline** once Bates is correct:
   ```
   POST /api/cases/:id/generate-timeline
   ```

---

### Pattern G.1 — Small sequence gap (1–2 Bates missing) — is it OCR error or a real production gap?

**Specific variant of Pattern G observed on a real case.**

**Symptoms**
- Doc in `bates_failed` with error like `Bates validation failed: sequence gap between pN (X) and pN+1 (X+2)`.
- Only 1 or 2 Bates numbers missing.
- Adjacent page may have lower OCR confidence (e.g. 0.75 vs 0.9+).

**This is the most important diagnosis in the runbook: OCR error vs real gap.** Low confidence alone is a red herring — many pages in noisy productions come in at <0.8 with perfectly readable stamps. The decisive test is filename-range arithmetic.

**The filename-arithmetic test**

The filename of a Bates-stamped production usually encodes the Bates range explicitly, e.g., `ACME DEF 000300 - 000372.pdf`. Compute:

```
N_range    = last_bates − first_bates + 1     (total Bates numbers claimed by filename)
N_physical = number of physical pages in the PDF
N_stamped  = pages with a Bates number extracted
N_unstamp  = N_physical − N_stamped            (pages accepted as intentionally unstamped)
N_gap      = N_range − N_stamped               (Bates numbers missing from the sequence)
```

- If `N_gap == N_unstamp` → the range balances; the "missing" Bates is a **real production gap** (page was withheld). Fix with `accept-bates`.
- If `N_gap == 0` and no stamp was cleared → contiguity error needs inspection, not a gap.
- If `N_gap > 0` AND the last-stamped page's OCR text explicitly shows the filename's end Bates → the filename is right, gap is real. `accept-bates`.
- If `N_gap > 0` AND the last-stamped page's Bates is `filename_end − N_gap` (i.e. you'd need the filename to be off by N_gap to balance) → **filename is off by one and OCR was probably right**, OR **OCR misread a page in the middle**. Inspect `bates_history` confidence for a telltale outlier. If there's a single clearly low-confidence page at the gap boundary, `override-bates` to force the correct value.

**Concrete example**

- Doc: `ACME DEF 000300 - 000372.pdf` — id `doc_abc123`
- `N_range = 372 − 300 + 1 = 73`
- `N_physical = 73`, `N_stamped = 72`, `N_unstamp = 1` (p58), `N_gap = 1` (Bates 000358 missing)
- Check: `N_gap (1) == N_unstamp (1)` → **range balances, real production gap**
- Confirmation: p73's OCR text literally ends with `ACME DEF 000372` → the filename's end matches the last stamp exactly.
- Contextual confirmation: the gap sits between an internal letter (p60, Bates 000357) and a formal case-status designation on a different form (p61, Bates 000359) — a natural production break where a page can be withheld for privilege/redaction review.

**Verdict: real gap. Fix:**
```
curl -u "$BASIC_AUTH_USER:$BASIC_AUTH_PASS" -X POST \
  https://your-app.onrender.com/api/documents/doc_abc123/accept-bates
```

**What we initially got wrong**

The low 0.75 OCR confidence on p61 made "OCR misread 138 as 139" look plausible at first. It wasn't — the confidence number is a general uncertainty signal, not a claim that specific digits are wrong. The filename-math test is what settled it. Always run the math before reaching for `override-bates`.

**When it IS an OCR error**

Same symptoms, but `N_gap ≠ N_unstamp` AND a specific suspect page has markedly lower confidence than its neighbours AND the filename end doesn't match the last-stamped page's OCR text. Then `override-bates` with explicit segments is the right call:

```
POST /api/documents/:id/override-bates
Body: { "segments": [
  {"startPage": 1,  "endPage": 57, "startBates": 79},
  {"startPage": 59, "endPage": 73, "startBates": 136}
]}
```
(Excluding the unstamped page so it stays untouched.)

---

### Pattern G.2 — Suspect Bates that looks like a common OCR digit confusion

**Heuristic**: when a Bates value looks out-of-place in a way that a single common OCR misread would explain, that's a strong clue — but **always verify against the actual page image** before acting. Common digit confusions:

| Likely printed | Commonly misread as | Example |
|---|---|---|
| `0` | `8` | `002` ↔ `802` |
| `8` | `0`, `3`, `6` | `008` ↔ `000`, `003`, `006` |
| `1` | `7`, `I`, `l` | `100` ↔ `700` |
| `5` | `6`, `3`, `8` | `050` ↔ `060` |
| `6` | `0`, `8`, `5` | `260` ↔ `200` |
| `3` | `8`, `5` | `300` ↔ `800` |
| `2` | `Z` (alpha only), `7` |  |

**How to use this**:
1. Before reaching for `override-bates`, ask: *if the suspect Bates were adjusted by a single common-confusion digit, would the sequence resolve cleanly?*
2. If yes → open the PDF page and read the stamp **with your own eyes**. Don't rely on the stored `extracted_text` — that's just OCR's best guess, which is what you're trying to verify.
3. If the printed stamp genuinely matches what OCR read (no misread), it's a real production gap → `accept-bates`. If the printed stamp differs, `override-bates` with the correct value.

**What NOT to do**:
- Don't silently trust the "8↔0 confusion" hypothesis and override without looking. That hypothesis is suggestive, not conclusive — sometimes an out-of-sequence Bates is genuinely what the producer stamped (e.g. a late-inserted page, or a misnumbered exhibit). Skipping the image check leads to overwriting correct data.
- Don't trust the OCR'd `extracted_text` as ground truth. When OCR is wrong about a Bates stamp, it's often also wrong about the surrounding body text, so re-reading the text won't save you.

**Reference — hallucinated-Bates case (a cover letter)**: a 2-page cover letter with no Bates stamps on either page came back with `p1=000001, p2=000802`. The "8↔0 confusion" hypothesis for 802→002 looked attractive. Opening the PDF revealed that **neither page has a Bates stamp at all** — the model fabricated both values because the retry prompt demanded 6 digits. Right fix: `accept-bates` (cover letter, no validation needed). Wrong fix would have been any `override-bates`.

---

### Pattern H — Case shows `bates_validation_status=passed` but a doc is still `bates_failed`

**Symptoms**
- `/api/cases/:id/stats` returns `error_documents: 1` (or more).
- `cases.bates_validation_status = 'passed'` (case was validated while those docs were in a different state).
- The stuck doc still shows `pipeline_stage = 'bates_failed'` on `/api/cases/:caseId/live`.

**Why it happens**
- Case-level validation marked the case `passed` based on the docs that were validated at the time it ran.
- A doc subsequently failed (OCR retry, late validation run), but no one re-ran case validation.
- Case-level passed-status does not mean every doc is fixed — it's a snapshot of when the case validator last ran.

**Fix**
This is a visibility bug, not a pipeline bug. The case is genuinely in a mixed state. Actions:

1. Fix the stuck doc first (Pattern G or G.1 above).
2. After the doc moves to `ready`, re-run case validation (Pattern D) or wait for the next heartbeat tick.
3. Confirm with `/api/cases/:caseId/pipeline` — `documents` should show all 26 docs at `ready`, 0 at `bates_failed`.

---

### Pattern I — `failed` jobs piling up in the UI

**Symptoms**
- `/queue` shows many jobs in `failed` status.
- Noise obscures new real failures.

**Why it happens**
- Exhausted 3 retry attempts legitimately, or old failures from before a code fix.

**Fix**
Heartbeat auto-deletes `failed` jobs older than **1 hour** (`cleanStaleFailedJobs`, `heartbeat.ts:451-481`). If you need to clear them now:

```sql
DELETE FROM job_queue
WHERE status = 'failed'
  AND (julianday('now') - julianday(updated_at)) * 24 > 1;
```

To requeue a specific failed job instead of deleting:

```sql
UPDATE job_queue
SET status = 'pending', attempts = 0, last_error = NULL, updated_at = datetime('now')
WHERE id = '<job-id>';
```

---

### Pattern J — OOM crashes on large PDFs

**Symptoms**
- Server crashes with "JavaScript heap out of memory" or OS OOM-killer.
- Happens predictably when processing files over 200 MB.

**Why it happens**
- Previously, pdf-lib parsed whole PDFs into the V8 heap. Fixed by switching to qpdf for all page operations.

**Fix**
1. Verify `qpdf` is installed on the host:
   ```bash
   which qpdf
   qpdf --version
   ```
   If missing, install it (macOS: `brew install qpdf`, Ubuntu: `apt install qpdf`).

2. Verify the semaphore on concurrent PDF downloads is in place (`0183db1`). If the host has low memory, lower `JOB_CONCURRENCY`.

3. For files >200 MB, expect manual babysitting — heartbeat logs them but doesn't retry.

---

## Direct DB diagnostic queries

Connect: `npm run db:psql` locally, `render psql scire-db` in prod. Useful queries:

**Queue summary by type and status:**
```sql
SELECT queue, status, COUNT(*) AS n
FROM job_queue
GROUP BY queue, status
ORDER BY queue, status;
```

**All currently stuck `processing` jobs:**
```sql
SELECT id, queue, payload, attempts, last_error,
       EXTRACT(EPOCH FROM (now() - updated_at::timestamp)) / 60
         AS stuck_minutes
FROM job_queue
WHERE status = 'processing'
ORDER BY updated_at ASC;
```

**Documents in error status:**
```sql
SELECT id, filename, pipeline_stage, error_message, updated_at
FROM documents
WHERE status = 'error'
ORDER BY updated_at DESC;
```

**Pipeline stage distribution for a case:**
```sql
SELECT pipeline_stage, COUNT(*) AS docs
FROM documents WHERE case_id = '<case-id>'
GROUP BY pipeline_stage;

SELECT p.pipeline_stage, COUNT(*) AS pages
FROM pages p JOIN documents d ON d.id = p.document_id
WHERE d.case_id = '<case-id>'
GROUP BY p.pipeline_stage;
```

**Bates audit trail for a document:**
```sql
SELECT page_number, source, previous_bates_number, new_bates_number, notes, created_at
FROM bates_history
WHERE document_id = '<document-id>'
ORDER BY created_at;
```

**Recent errors from app log:**
```sql
SELECT level, source, message, created_at
FROM app_log
WHERE level IN ('error', 'warn')
ORDER BY id DESC
LIMIT 50;
```

---

## API endpoints cheat sheet

Case-level:
- `POST /api/cases/:id/sync` — re-sync from Google Drive (`?force=true` re-pulls everything)
- `POST /api/cases/:id/generate-timeline` — queue timeline extraction for all docs
- `POST /api/cases/:id/generate-overview` — queue AI case overview
- `POST /api/cases/:id/reprocess-empty-pages` — find & re-OCR pages with no text
- `POST /api/cases/:id/dedup-individuals` — group individual name aliases
- `GET /api/cases/:caseId/stats` — doc/page/error counts
- `GET /api/cases/:caseId/live` — real-time progress
- `GET /api/cases/:caseId/pipeline` — pipeline stage distribution
- `GET /api/cases/:caseId/timeline-progress` — timeline generation progress

Document-level:
- `POST /api/documents/:id/reprocess` — full reset + re-ingest
- `POST /api/documents/:id/reprocess-pages?pages=1,2,3` — re-OCR specific pages
- `POST /api/documents/:id/generate-summary` — doc summary + classification
- `POST /api/documents/:id/override-bates` — force Bates values (body: `{startBates, endPage}` or `{segments}`)
- `POST /api/documents/:id/accept-bates` — accept current Bates, skip validation
- `GET /api/documents/:id/bates-history` — audit trail of Bates changes

---

## Quick recovery playbook

| Symptom | First action |
|---------|--------------|
| Queue looks jammed | Check `/queue` — if jobs are moving, wait. Heartbeat clears most stuck states within 2 minutes. |
| One doc won't finish | `POST /api/documents/:id/reprocess` |
| Bates is wrong | `GET /api/documents/:id/bates-history` then `POST /api/documents/:id/override-bates` |
| Doc in `bates_failed` with small (1-2) sequence gap | Check bates-history for low-conf OCR on adjacent page → `override-bates` with segments, or `accept-bates` if the gap is real (Pattern G.1) |
| Case status says `passed` but a doc is `bates_failed` | Fix the stuck doc first (Pattern G or G.1), then heartbeat re-runs case validation (Pattern H) |
| Search misses content | `POST /api/cases/:caseId/reprocess-empty-pages` |
| Case validation stuck | Wait for heartbeat (within 120s), or queue `case_bates_validate` via SQL (Pattern D) |
| Many failed jobs piling up | Wait — heartbeat clears >1 hr old failures automatically |
| Large file keeps OOMing | Check `qpdf` is installed; lower `JOB_CONCURRENCY`; consider splitting the file |
| Heartbeat not running | Check `HEARTBEAT_INTERVAL_SEC` env var — default 120, `0` disables |

---

## Escalation thresholds

Hand back to engineering if any of these hold after running the above:

- Heartbeat is running but the same stuck state recurs every cycle → there's a real bug, not an operational hiccup.
- A document with `attempts >= 3` that isn't a big file and still fails on reprocess — code needs a fix.
- Pattern not in this runbook — document the new failure mode and add it here.
- Any sign that manual Bates overrides are being wiped out by a subsequent run — regression of `882f5e8`.

---

## Incident log

Concrete stuck-case fixes applied in prod. Each entry records what was wrong, what was done, and the outcome, so the next operator can pattern-match fast.

### Example — `ACME DEF 000300 - 000372.pdf`

- **Symptom:** case stats showed `error_documents: 1`; one doc stuck in `pipeline_stage = 'bates_failed'` with error `Bates validation failed: sequence gap between p60 (000357) and p61 (000359)`. Heartbeat was correctly flagging "needs attention" every 120s but not auto-retrying (by design — `bates_failed` is excluded from Check 6).
- **Initial hypothesis:** OCR misread 000358 as 000359 on p61 (confidence 0.75, lower than neighbours).
- **Decisive diagnostic:** filename-arithmetic test (Pattern G.1). Filename range `372 − 300 + 1 = 73`. Doc had 73 physical pages, 72 stamped + 1 unstamped (p58), exactly one missing Bates (000358). `N_gap == N_unstamped` → range balances, real production gap. p73's OCR text explicitly ended `ACME DEF 000372`, confirming the filename's end matched the actual last stamp. The gap between an internal letter (p60) and a formal case-status designation on a different form (p61) was a natural production break where a single page had been withheld.
- **Fix applied:**
  ```
  curl -u "$BASIC_AUTH_USER:$BASIC_AUTH_PASS" -X POST \
    https://your-app.onrender.com/api/documents/doc_abc123/accept-bates
  → {"ok":true,"filename":"ACME DEF 000300 - 000372.pdf"}
  ```
- **Outcome:** doc moved from `bates_failed` → `bates_validated`. Case stats: `error_documents: 1 → 0`, `completed_documents: 25 → 26`. Case-level validation re-runs automatically within 120s via heartbeat Check 4 (Pattern H).
- **Lesson:** low OCR confidence alone is NOT sufficient evidence of a misread. Always run the filename-arithmetic test before reaching for `override-bates`. If the range balances, the gap is real and `accept-bates` is the correct remedy.
- **Related change in the same session:** heartbeat Check 6 (`retryErroredDocuments`) was updated to emit richer diagnostic info for `bates_failed` docs — total pages, missing-Bates count, min OCR confidence, low-confidence page count, and a one-line remediation hint.
