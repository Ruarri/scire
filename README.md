# Scire

> *Scire* — Latin, *"to know."* The root of *scienter*, the law's
> standard for knowledge of the facts. Discovery is where a case
> becomes knowable; Scire is for knowing it faster.

Automated processing, classification, and timeline generation for litigation discovery. Scire ingests Bates-stamped documents from Google Drive — PDFs, images, or plain text — extracts text (including OCR for scans and handwriting), identifies and validates Bates numbers on every page, classifies and summarizes each document, and — on demand — produces a chronological Evidence Timeline and a handover-style Case Overview synthesized across every file in the case.

Scire's core — ingestion, OCR, Bates validation, canonical dedup, timeline, and overview — is domain-agnostic. Its analysis layer (document classification, timeline rules, case overview) is prompt-driven and tunable per practice area, so the same pipeline serves discovery across a range of litigation types.

## Screenshots

*All screenshots use synthetic demo data — fictional matters, parties, and documents.*

**Cases** — every matter with its document counts and pipeline status.

![Cases dashboard](docs/screenshots/cases-list.png)

**Case Overview** — an AI-synthesized handover summary of the whole matter, generated from the documents.

![Case Overview](docs/screenshots/case-overview-eldercare.png)

**Files** — per-document type, processing status, and Bates-validation (BV) state.

![Files](docs/screenshots/files.png)

**Evidence Timeline** — a near-verbatim chronology built from canonical pages, every entry cited to its Bates page.

![Evidence Timeline](docs/screenshots/evidence-timeline.png)

**Individuals** — people deduplicated across the timeline, with their roles and mentions.

![Individuals](docs/screenshots/individuals.png)

## Core Principles

- **Staged pipeline with quality gates** — processing is split into discrete stages (OCR, Bates extraction, validation, canonical marking). Each stage's output is verified before the next stage begins. No downstream processing happens on unreliable data.
- **Idempotent** — every job can be safely re-run. Each handler checks preconditions and skips work already done.
- **Source documents are truth** — files never leave Google Drive. The Timeline of Evidence is built from raw page text, not pre-processed summaries.
- **Auditable** — every extracted fact links back to a specific Bates-numbered source page. Canonical pages are identified and tracked.

## Architecture

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full processing pipeline and design rationale.

### Stack

- **Node.js** with **Hono** — API server and server-rendered admin UI
- **Postgres** — database for documents, pages, timeline events, job queue, and logs (Render managed in prod; Homebrew locally)
- **Postgres-backed job queue** — concurrent processing with exponential backoff and priority ordering
- **Google Drive API** — source file storage (files never leave Google Drive)
- **OpenAI GPT-5.4-mini** — OCR + Bates extraction in one pass (Stage 2)
- **OpenAI GPT-5.4** — OCR retry for low-confidence pages, Bates retry for missing stamps (Stage 4)
- **Claude Sonnet** — document summaries, document-type classification, case-level Evidence Timeline, case-level narrative Overview
- **qpdf** — all PDF page operations (page counting, page-range extraction, encryption stripping). Streams files with <10 MB memory regardless of size. Installed in the Docker image; locally via `brew install qpdf`
- **pdf-lib** — used only in test fixtures for generating synthetic PDFs; not in the production pipeline

### Processing Pipeline

```
Stage 1: Ingest    — Sync from Google Drive, download PDFs, create page records
Stage 2: OCR+Bates — GPT-5.4-mini extracts text AND Bates stamps in one pass;
                     low-confidence pages auto-upgrade to GPT-5.4 one at a time
Stage 3: Validate  — Normalize Bates, local regex for misses, advance to validation
Stage 4: Doc Check — Sequential walk page 1→N: auto-correct digit misreads,
                     fill missing from offset, GPT-5.4 retry for genuine mismatches
Stage 5: Canonical — Case-wide cross-document dedup, canonical page marking
Stage 6: Timeline  — Near-verbatim Timeline of Evidence from canonical pages only
```

Before OCR begins, the system detects the Bates format from document filenames across the case (e.g. "6-digit zero-padded, known examples 000441, 004810"). This format profile is passed into every OCR job so the model knows exactly what to look for. A local regex fallback extracts Bates from the OCR text if the model misses it.

Each stage advances automatically. Quality gates prevent advancement — a single missing Bates or sequence gap fails document validation. Every write to a page's Bates value is recorded in an append-only `bates_history` audit table (source, model, previous/new value, confidence, notes) so every change is traceable.

### Bates validation (Stage 4)

The validator uses a simple sequential walk from page 1:

1. **Determine offset** from filename (bracketed ranges like `[0500-0502]` preferred, then leading ranges, then inline 6-digit numbers). 4-digit years (2019–2099) in case numbers are skipped. Falls back to longest contiguous run of consistent pages.
2. **Walk pages 1→N**: each page's Bates is checked against `page_number + offset`. Leading-digit misreads (e.g. `020203` vs `000203`) and ±2 digit confusion are auto-corrected. Missing pages are filled from offset when confidence is high.
3. **Manual overrides are sacrosanct** — any page with `source = 'manual'` in `bates_history` is never touched by the validator.
4. **20+ consecutive pages without Bates** → flagged as potentially non-Bates-stamped.
5. **Final gate**: remaining gaps or sequence errors → document fails validation with a clear error message.

Inline Bates editing is available on the document detail page — click "missing" or double-click an existing Bates number to edit. Every edit is logged in `bates_history` and triggers revalidation.

### OCR step

The OCR stage is deliberately simple. For each page chunk we ask the model for exactly four things:

1. **All visible text** on the page, verbatim — body text, handwriting, margin stamps, form fields, timestamps. `[illegible]` for unreadable portions. Empty string if the page has no text at all.
2. **Inline descriptions of non-text content** in square brackets, e.g. `[photograph showing bruising to left eye]`, `[hand-drawn diagram of cell layout]`, `[medical body chart with markings]`.
3. **Bates stamp** as a zero-padded 6-digit number, or `null`.
4. **Confidence score** 0.0 to 1.0.

If confidence is below 0.5 on `gpt-5.4-mini`, that single page (and only that page) is re-queued on `gpt-5.4`. No looping — one upgrade step per page.

If the model returns malformed JSON or refuses ("I don't see pages 21–30..."), the OCR call throws and the queue retries the batch. Silent-empty rows that fake a successful extraction are not tolerated — every page either gets real text, gets empty text with confidence 0, or the job fails loud.

### PDF page operations (qpdf)

All PDF page operations — page counting, page-range extraction, encryption stripping — go through `qpdf` CLI rather than pdf-lib. qpdf streams files with near-zero memory (<10 MB per invocation regardless of file size), so a 610 MB medical-records PDF is handled identically to a 1 MB letter. No in-memory PDF parsing, no caches, no per-type concurrency caps.

Each document's source PDF is downloaded once to a disk cache (`/data/pdf-cache/{docId}.pdf` on Render, `/tmp` locally). Concurrent OCR batches and Bates-retry jobs for the same document read from the cached file — no re-downloads. The cache is evicted when `checkOcrComplete` confirms all pages are done. A download semaphore (`MAX_CONCURRENT_DOWNLOADS`, default 3) gates how many PDFs buffer in memory during the download-to-disk phase.

### Encrypted PDFs

Many Bates-stamped productions ship PDFs with the `/Encrypt` dict set even though no password is required. During the download-to-disk phase, Scire always runs `qpdf --decrypt` on the cached file. On unencrypted files this is a fast no-op (≈100 ms); on encrypted ones it strips the flag transparently. If a PDF genuinely needs a password, qpdf exits non-zero and the error surfaces in the document's `error_message`.

### Cost

OCR with GPT-5.4-mini costs approximately **$0.004/page** (≈$4 per thousand pages). Low-confidence pages auto-upgrade to GPT-5.4 for retry. A 7,000-page case costs roughly $30 total including Bates extraction, validation retries, and timeline generation.

## Setup

### Prerequisites

- [Node.js](https://nodejs.org/) v22+
- [Postgres](https://www.postgresql.org/) 14+ on `PATH` — `brew install postgresql@18 && brew services start postgresql@18` on macOS. Render provisions the production Postgres via `render.yaml`.
- [qpdf](https://qpdf.readthedocs.io/) on `PATH` — `brew install qpdf` on macOS; preinstalled in the Docker image. Used to decrypt PDFs with encryption flags set but no password (common in Bates-stamped productions).
- [poppler](https://poppler.freedesktop.org/) on `PATH` — `brew install poppler` on macOS. Provides `pdftoppm` for rendering PDF pages as images (used by the MCP `view_page` tool).
- A [Google Cloud project](https://console.cloud.google.com) with Drive API enabled and OAuth 2.0 credentials
- An [OpenAI API key](https://platform.openai.com) (for OCR and Bates extraction)
- An [Anthropic API key](https://console.anthropic.com) (for summaries, classifications, overviews, timelines)
- (Optional) A [Resend API key](https://resend.com) for email notifications

### Quick Start

```bash
npm install
cp .env.example .env
# Edit .env with your API keys and set:
#   DATABASE_URL=postgresql://<your-os-user>@localhost:5432/scire
npm run db:setup   # creates the 'scire' database and applies schema.pg.sql
npm run dev
```

Visit http://localhost:3000

### Google Drive Setup

1. Create a GCP project (free, works with personal Gmail)
2. Enable the Google Drive API
3. Create OAuth 2.0 credentials (Web application)
4. Add `http://localhost:3000/auth/google/callback` as redirect URI
5. Add yourself as a test user in the OAuth consent screen
6. Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env`
7. Visit `/settings` in the app and click "Connect Google Drive"

### Configuration

Copy `.env.example` to `.env` and set the variables below. The
**Required** ones must be present for the app to run; everything else
has a sane default and only needs setting to override.

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `DATABASE_URL` | **Yes** | — | Postgres connection string. |
| `OPENAI_API_KEY` | **Yes** | — | OCR + Bates extraction (GPT-5.4-mini, GPT-5.4 retry). |
| `ANTHROPIC_API_KEY` | **Yes** | — | Timelines, classification, case overviews (Claude Sonnet). |
| `GOOGLE_CLIENT_ID` | For Drive | — | Google OAuth client — connects Google Drive as the document source. |
| `GOOGLE_CLIENT_SECRET` | For Drive | — | Google OAuth client secret. |
| `BASIC_AUTH_USER` | **Prod** | — | Basic-auth username. Empty disables auth in local dev; **required in production** (the app refuses to start without it). |
| `BASIC_AUTH_PASS` | **Prod** | — | Basic-auth password. |
| `PORT` | No | `3000` | HTTP port. |
| `NODE_ENV` | No | — | Set to `production` in prod (enforces auth + production logging). |
| `DATA_DIR` | No | OS temp dir (`/data` on Render) | Directory for the PDF download cache. |
| `JOB_CONCURRENCY` | No | `50` | Max parallel queue jobs. Also tunable at runtime from Settings; ≈20 on a 2 GB host. |
| `MAX_CONCURRENT_DOWNLOADS` | No | `3` | Max PDFs buffered during the download-to-disk phase. |
| `HEARTBEAT_INTERVAL_SEC` | No | `120` | Self-healing sweep interval, in seconds; `0` disables. |
| `SYNC_INTERVAL_MIN` | No | `60` | Google Drive auto-sync interval, in minutes; `0` disables. |
| `SYNC_TZ` | No | `America/New_York` | Timezone for the business-hours sync window. |
| `SYNC_BUSINESS_HOURS_START` | No | `9` | Hour (0–23) the sync window opens. |
| `SYNC_BUSINESS_HOURS_END` | No | `18` | Hour (0–23) the sync window closes. |
| `SYNC_INCLUDE_WEEKENDS` | No | `false` | Set `true` to also sync on weekends. |
| `RESEND_API_KEY` | No | — | Enables email notifications via Resend. |
| `NOTIFICATION_EMAIL` | No | — | Recipient address for notifications. |
| `ENV_LABEL` | No | — | Label shown in the UI to distinguish environments. |

The **MCP server** (`npm run mcp`) is a separate process with its own two
variables — `SCIRE_API_URL` and `SCIRE_MCP_KEY` (see the MCP section
below) — not part of the web app's environment.

## Testing

```bash
npx vitest run           # run all tests once
npx vitest               # watch mode
npx tsc --noEmit         # typecheck
```

Tests in `tests/` cover Bates format detection (filename parsing, range inference), Bates extraction from OCR'd text (prefix handling, edge-of-page regex, profile-aware filtering), Bates validation (filename offset parsing, year skipping, bracket preference), Bates prefix helpers (`parseBates`, `formatBates`, `pageRef`), PDF operations (qpdf page slicing, caching), individual-dedupe surname bucketing, and MCP API auth/security (key validation, read-only enforcement, key lifecycle, response shapes).

## Admin UI

| Page | Path | Description |
|------|------|-------------|
| Cases | `/` | Dashboard with pipeline step indicators per case |
| Case Overview | `/cases/:id/overview` | Versioned narrative summary. Regenerate from documents or edit manually — every version is preserved. Download as .doc |
| Files | `/cases/:id` | Document list with inline **Type** column (auto-classified), pipeline progress, Bates validation status, event tags |
| Document | `/documents/:id` | Per-page breakdown, Bates numbers (clickable — opens PDF viewer), OCR confidence, text preview, summary. **Has Bates range** toggle to mark non-Bates docs (cover letters, TOCs) |
| Search | `/cases/:id/search` | Full-text search across pages and timeline events |
| Evidence Timeline | `/cases/:id/timeline` | Case-level Evidence Timeline with versioning, sortable columns, CSV export. Bates references are clickable deeplinks — opens the source PDF at the correct page in a right-hand drawer |
| Individuals | `/cases/:id/individuals` | Filterable index of named people from the timeline, with role badges, mention counts, and clickable Bates references. Auto-deduplicated |
| Config | `/cases/:id/config` | Rename, update description, sync, reprocess all documents, delete |
| Queue | `/queue` | Combined job queue summary + application logs. Auto-refreshes (3s when active, 10s when idle) |
| Settings | `/settings` | Google Drive connection, MCP API key management |

### Evidence Timeline

The Evidence Timeline is a **crisp narrative of the core events under investigation** — not a complete record of everything in the production. Built from canonical pages only (deduplicated across documents), it's generated on demand and versioned.

- **Date** (ISO in DB, MM/DD/YYYY display) | **Time** | **Event** (short location + action) | **Notes** (near-verbatim quotes) | **Individuals** | **Document Type** (controlled vocabulary) | **Bates**

**Scope-aware filtering.** The latest `case_overviews` row is injected into every extraction call so Claude knows *which* dispute it's building a timeline for. The prompt then filters aggressively at the event level:

- **In:** the incident(s) the claims arise from, formal complaints and their resolution, correspondence + filings, acute/incident-triggered events (injuries, emergency actions, new findings), material status/condition/role changes, transfers, disciplinary actions, procedural milestones
- **Out:** routine/unchanged activity, training/certification records, policy revision dates, form metadata, historic citations, log entries not naming a party, personnel background, confidentiality headers, routing slips

One row per **substantive event**, not per filing step: a complaint that's filed, routed, and responded to is one row (with combined Bates refs), not three. Multiple same-day entries with no change are one row. Near-verbatim quoting is preserved for events that do belong — scope is narrowed, detail isn't.

If no case overview exists for a case, timeline generation falls back to the case description, then to the case name alone with a warning log — without case context the filter is substantially weaker. Generate the overview first for sharpest results.

Documents are processed in ascending page-count order — small focused documents first, large compilations last.

### Document classification & summaries

Every document carries two Claude-generated metadata fields surfaced throughout the UI:

- **`document_type`** — a short controlled-vocabulary label drawn from a preferred list but free to coin a matter-appropriate one (e.g. "Medical Record", "Complaint", "Incident Report", "Deposition", "Internal Memo", "Board Minutes", "Email", "Log Book"). Shown as a sortable column on the Files tab and on the document detail page. Generated per-doc by the `classify_document` job.
- **`summary`** — a 2–4-sentence Markdown summary. Rendered on the document detail page and used as compressed input to the Case Overview job so the overview generator doesn't have to re-read every page of every document.

Both can be regenerated on demand from the document page ("Generate summary" / "Regenerate" button). The Case Overview job also fills in either field for any documents still missing them before synthesizing the case-level summary.

### Case Overview

A handover-style case summary synthesized from every document in the case. Generation:

1. Ensures every document has a `summary` and `document_type` — fills in any that are missing
2. Aggregates filename, type, summary, page count, and Bates range for each doc
3. Passes that to Claude Sonnet with a paralegal-framed 10-section template: **Case Overview · Parties · Background Facts · Claims & Causes of Action · Defences · Key Arguments · Key Evidentiary Filings · Procedural History · Upcoming Deadlines & Open Issues · Risks & Assessment**
4. Appends the result to `case_overviews` — an append-only table where the current overview is just the latest row

Every regeneration and every manual edit (via the "Edit manually" button) saves a new version; prior versions stay selectable from a dropdown. Claude is instructed to flag any section not supported by the source documents as "Not evidenced in the documents reviewed" rather than speculate.

## MCP Server (Claude Desktop Integration)

Scire ships an MCP (Model Context Protocol) server that lets Claude Desktop query case data conversationally — ask questions, generate reports, cross-reference facts, and dig into specifics through Claude's native chat UI.

### Architecture

```
Claude Desktop (local)
    ↕ stdio (JSON-RPC)
scire MCP server (local Node.js process)
    ↕ HTTPS (API key auth)
Scire API (Render)
    ↕ internal pg
Postgres
```

The MCP server is a thin HTTP client — no database credentials leave the server. All query logic and access control live in the Scire API behind dedicated, revocable API keys.

### Setup

1. Go to **Settings** in the Scire web UI and create an MCP API key (give it a name like "Claude Desktop")
2. Add to `~/Library/Application Support/Claude/claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "scire": {
      "command": "npx",
      "args": ["tsx", "/path/to/scire-demo/src/mcp-server.ts"],
      "env": {
        "SCIRE_API_URL": "https://your-app.onrender.com",
        "SCIRE_MCP_KEY": "mcp_..."
      }
    }
  }
}
```

3. Restart Claude Desktop (Cmd+Q, reopen)
4. Look for the hammer icon — 12 Scire tools should appear

### Remote MCP connector (claude.ai, mobile, Claude Code)

The same tools are also served over HTTPS at `/mcp`
(MCP Streamable HTTP, stateless), so no local process is
needed:

1. Create a key in **Settings → MCP API Keys** (e.g. "claude.ai").
2. In claude.ai: **Settings → Connectors → Add custom connector**.
   URL: `https://<your-app>.onrender.com/mcp/<mcp-key>` — leave
   the OAuth fields blank. The connector is then available in
   every chat, on web, desktop and mobile.
3. Claude Code (or any client that can send headers) can keep
   the key out of the URL:
   ```bash
   claude mcp add --transport http scire https://<your-app>.onrender.com/mcp \
     --header "Authorization: Bearer mcp_..."
   ```

The key-in-URL form exists because claude.ai custom
connectors can't send custom headers — treat that URL like a
password. Revoking the key in Settings cuts it off instantly.
Tool calls run in-process against the same read-only
`/api/mcp/*` routes, so auth, read-only enforcement and audit
logging are identical to the stdio server.

### Available Tools

| Tool | Description |
|------|-------------|
| `list_cases` | List all cases with document counts |
| `get_case` | Case detail with document statistics |
| `get_case_overview` | Narrative case summary |
| `get_case_timeline` | Chronological merged timeline |
| `get_individuals` | Named people with mention counts and dedup groups |
| `get_bates_index` | Full Bates range listing per document |
| `list_documents` | All documents with metadata, summaries, Bates ranges |
| `get_document` | Single document detail |
| `get_pages` | Page text, Bates numbers, OCR confidence, PDF deep links (paginated) |
| `get_page_content` | Full text + PDF link for a single page — use for viewing specific Bates references |
| `view_page` | Render a page as an image Claude can see and analyze — photographs, diagrams, handwriting |
| `get_document_timeline` | Per-document timeline events |
| `search` | Full-text search across all page content |
| `lookup_bates` | Find the document/page for a specific Bates number, with PDF deep link |

Every tool response includes clickable markdown links (`[Open page in PDF viewer](url)`) that the user can click in Claude Desktop to view the actual source page in their browser. The `view_page` tool additionally returns the page as an inline image that Claude can directly analyze — useful for photograph pages, handwritten notes, diagrams, and forms where OCR text alone is insufficient. Page images are rendered as JPEG at 150 DPI via `pdftoppm` (poppler), keeping them under the 1MB MCP content limit while remaining readable.

### Security

- **No database credentials leave the server** — MCP server talks only to the HTTPS API
- **Dedicated API keys** — managed in Settings, named, revocable at any time
- **Read-only** — the MCP API surface only executes SELECT queries; all mutation methods return 405
- **Audit logged** — every MCP API request logged to `app_log`
- **HTTPS in production** — all data encrypted in transit

### API Keys

MCP API keys are managed in **Settings → MCP API Keys**. Each key has an optional name, can be shown/hidden in the UI, and can be revoked instantly. Revoking a key immediately blocks any MCP client using it.

## API

| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/api/cases` | Create a case (accepts full Drive URL or folder ID) |
| `POST` | `/api/cases/:id/sync` | Trigger Google Drive sync |
| `GET` | `/api/cases/:id/live` | Live progress data (polled by UI) |
| `GET` | `/api/cases/:id/pipeline` | Pipeline stage counts (documents and pages per stage) |
| `POST` | `/api/documents/:id/reprocess` | Force reprocess an entire document (**wipes OCR text — takes hours on large files, use sparingly**) |
| `POST` | `/api/documents/:id/reprocess-pages?pages=1,2,3` | Re-OCR specific pages in place without touching the rest of the doc |
| `POST` | `/api/cases/:id/reprocess-empty-pages` | Find every page in the case whose `extracted_text` is empty and re-OCR just those pages |
| `POST` | `/api/cases/:id/generate-timeline` | Generate/regenerate Evidence Timeline |
| `POST` | `/api/cases/:id/generate-overview` | Generate/regenerate case-level narrative overview (fills missing doc summaries + types along the way) |
| `GET` | `/api/cases/:id/overviews` | List every version of the case overview (newest first) |
| `GET` | `/api/cases/:id/overview` | Latest case overview |
| `PUT` | `/api/cases/:id/overview` | Save a manually-edited overview as a new version |
| `POST` | `/api/documents/:id/generate-summary` | Regenerate this document's summary and re-classify its type |
| `POST` | `/api/documents/:id/override-bates` | Force sequential Bates from `{startBates: N}`. Records every change in `bates_history`. Marks doc as `bates_validated`. |
| `POST` | `/api/documents/:id/accept-bates` | Accept current Bates as-is and mark doc `bates_validated`. For docs where manual review confirms values are OK despite validation gaps. |
| `PUT` | `/api/documents/:id/bates-range` | Toggle Bates range on/off (`{hasBatesRange: true/false}`). OFF clears Bates data and advances to ready; ON re-queues Bates extraction. Auto-reclassifies on toggle. |
| `GET` | `/api/cases/:id/search?q=` | Full-text search across pages and events |
| `GET` | `/api/cases/:id/bates/:num` | Look up a specific Bates number |
| `GET` | `/api/documents/:id/pdf` | Stream document PDF (downloads from Drive on cache miss, Range request support) |
| `GET` | `/api/bates/resolve?ref=X&case=Y` | Resolve a Bates reference to `{documentId, pageNumber}` — supports prefixed (`D 416`, `ACME MED. 000600`) and bare (`000416`) formats |
| `GET` | `/go/bates?ref=X&case=Y` | 302 redirect to PDF at the correct page (for external sharing) |
| `POST` | `/api/cases/:id/reprocess-all` | Reprocess every document in a case (**full pipeline reset — takes hours, use sparingly**) |
| `GET` | `/api/mcp/keys` | List MCP API keys (basic auth) |
| `POST` | `/api/mcp/keys` | Generate a new MCP API key (basic auth) |
| `DELETE` | `/api/mcp/keys/:id` | Revoke an MCP API key (basic auth) |
| `GET` | `/api/mcp/cases` | MCP: list cases (API key auth) |
| `GET` | `/api/mcp/cases/:id/overview` | MCP: case overview (API key auth) |
| `GET` | `/api/mcp/cases/:id/timeline` | MCP: case timeline (API key auth) |
| `GET` | `/api/mcp/cases/:id/search?q=` | MCP: full-text search (API key auth) |

## How It Works

1. **Create a case** with a Google Drive folder URL containing discovery PDFs
2. Scire syncs the folder, discovering all PDF files
3. Each document is downloaded and split into pages. Bates format is detected from all filenames in the case (**Stage 1: Ingest**)
4. Page chunks are sent to GPT-5.4-mini which returns text (with inline descriptions of any images or sketches), Bates stamps, and a per-page confidence score. Any page that comes back with confidence < 0.5 is re-queued individually on GPT-5.4. Local regex fallback catches Bates numbers the model misses (**Stage 2: OCR+Bates**)
5. Bates numbers are normalized and validated per-document — contiguity checked, duplicates resolved, remaining gaps retried with GPT-5.4 on the actual PDF image (**Stages 3-4**)
6. Once all documents pass validation, cross-document deduplication marks canonical pages — comparing content to flag mismatches (**Stage 5: Case Validation**)
7. The Timeline of Evidence is generated from canonical pages only (**Stage 6: Timeline**)
8. Google Drive is re-synced hourly during business hours (9a–6p America/New_York, weekdays) to detect new uploads. Configurable via `SYNC_*` env vars.

### Individuals index

A filterable list of every named person from the Evidence Timeline, built on-the-fly from existing timeline data. Each entry shows: name, role badge, mention count, up to 5 key event descriptions with dates, and aggregated Bates references. Noise-filtered to skip bare titles and role abbreviations.

**Name deduplication** runs automatically as part of timeline generation. After all per-document timeline jobs complete, names are pre-grouped by extracted surname (handling "Last, First" forms, role suffixes like "plaintiff" / "witness", and ID-based matching), then sent to Claude in batches of 300 for merge decisions. The prompt is conservative — same last name alone isn't enough, and genuinely different people with the same surname are kept separate. Procedural role descriptors (plaintiff, claimant, witness) are treated as non-differentiating. Results are cached per timeline version.

## Multiple Bates productions per case

Real cases often contain documents from multiple productions, each with its own Bates prefix and numbering range. For example, one case has pages stamped "ACME DEF 000001–000420" alongside a separate medical-records production stamped "ACME MED. 0001–0900". Another's federal-court file has three internal sub-ranges within a single PDF.

**What works today:**
- Per-document multi-segment detection (contiguous runs at different offsets within one file)
- The `multi_segment` validation note with sub-range breakdown
- Timeline Bates references preserve production prefixes as they appear on the stamp, so citations correctly identify which production a page comes from
- The override-bates API supports multi-segment overrides (`{segments: [...]}`)

**Not yet modeled:**
- Case-level awareness of which Bates prefix ranges exist (auto-detected from page data)
- Per-production grouping in the UI (e.g. showing "ACME DEF" and "ACME MED." as separate production sets on the case overview)
- Cross-production dedup awareness (same numeric Bates under different prefixes = different pages, not duplicates)
- A production-prefix registry on the case that downstream features (timeline, overview, search) can reference

These are enhancements worth building when case complexity demands it — the current system handles multi-production data correctly at the page level, it just doesn't surface the production structure explicitly in the UI.

## Large File Support

- All PDF page operations go through qpdf (streaming, <10 MB per invocation) — no file-size ceiling for processing
- Files under 50 MB: OCR'd in batches of 10 pages
- Files over 50 MB: batches of 2 pages (reduces OpenAI upload size per call)
- Pages exceeding OpenAI's 50 MB file limit are automatically split into individual page jobs
- Source PDFs are cached on disk once per document; concurrent OCR/retry jobs share the cached file

## Deploying to Render

Scire ships with a `render.yaml` Blueprint and a `Dockerfile`. One web service, one managed Postgres database, plus a small persistent disk for the PDF download cache.

### First-time setup

1. Push this repo to GitHub (it already is, if you're reading this)
2. In the [Render dashboard](https://dashboard.render.com): **New → Blueprint**, pick this repo. Render reads `render.yaml` and creates the web service + disk automatically.
3. Open the new service → **Environment** and fill in every key marked `sync: false` in `render.yaml`:
   - `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
   - `BASIC_AUTH_USER`, `BASIC_AUTH_PASS`
   - `RESEND_API_KEY`, `NOTIFICATION_EMAIL` (optional)
4. In your [GCP OAuth client](https://console.cloud.google.com/apis/credentials), add `https://<your-app>.onrender.com/auth/google/callback` to the authorized redirect URIs.
5. Visit `https://<your-app>.onrender.com/settings` and click **Connect Google Drive** to complete the OAuth flow. The refresh token is persisted in the `settings` table in Postgres and survives redeploys.

### Deployment branches

Render does **not** watch `main` by default — it watches the `production` branch. Pushes to `main` land without deploying, which gives you a staging step before anything hits prod.

To promote code from `main` to prod:

```bash
git checkout production
git merge --ff-only main
git push origin production
```

Render picks up the push, builds the Docker image, deploys it. First deploy after a restart picks up the new code cleanly because the 30s `kill_timeout` gives the job processor time to drain in-flight LLM calls before SIGKILL.

To change which branch Render tracks, use `render services update <service-id> --branch <name>` or the dashboard Settings page.

### Sizing & concurrency

`render.yaml` defaults to the **Standard** plan (2 GB RAM, 1 CPU, ≈$25/mo) with a managed Postgres instance (≈$6/mo) and a 3 GB persistent disk for the PDF cache (≈$0.75/mo) — **≈$32/mo total**.

| Var | Default (local / Render) | What it controls |
|---|---|---|
| `JOB_CONCURRENCY` | 50 / 20 | Total concurrent jobs. All job types are cheap now (qpdf uses <10 MB per invocation). The ceiling on Render comes from qpdf subprocess memory: 20 concurrent × ≈100 MB native memory = ≈2 GB. |
| `MAX_CONCURRENT_DOWNLOADS` | 3 / 3 | How many PDFs can be downloading (buffered as ArrayBuffer in memory) at once. Gates the download-to-disk phase; jobs reading from an already-cached file skip this. |

Most wall time is spent waiting on OpenAI/Claude responses (10–30s per call), not in qpdf (≈100ms). So 20 concurrent already saturates the API parallelism; higher values mostly help when many small docs are ingesting simultaneously.

### Watching it run

- **Logs** — Render dashboard → service → **Logs** tab, or `render logs --resources <svc-id>` locally
- **Shell** — Render dashboard → service → **Shell** tab (opens a terminal on the running container; useful for inspecting the PDF cache at `/data/pdf-cache/`)
- **psql** — `render psql scire-db` from the CLI, or the DB tab in the dashboard
- **Metrics** — Render dashboard → service → **Metrics** tab (CPU, memory, bandwidth)

### MCP query log

Every MCP API request is logged to `app_log` with `source = 'mcp'` and the API key name. Useful diagnostic queries:

```sql
-- Usage summary by API key
SELECT
  substring(message from '\[key: (.+)\]') as key_name,
  COUNT(*) as requests,
  MIN(created_at) as first_seen,
  MAX(created_at) as last_seen
FROM app_log WHERE source = 'mcp'
GROUP BY 1 ORDER BY 2 DESC;

-- Usage by key + endpoint
SELECT
  substring(message from '\[key: (.+)\]') as key_name,
  substring(message from 'GET (.+) \[') as endpoint,
  COUNT(*) as hits
FROM app_log WHERE source = 'mcp'
GROUP BY 1, 2 ORDER BY 1, 3 DESC;

-- Recent requests (last 20)
SELECT message, created_at
FROM app_log WHERE source = 'mcp'
ORDER BY created_at DESC LIMIT 20;
```

### Backups

The Render-managed Postgres instance takes **automated daily snapshots with a 7-day retention window** — no app-level cron needed. Restore via the DB → Recovery tab in the dashboard.

## Graceful shutdown

The job processor drains on `SIGTERM` / `SIGINT`. When `tsx watch` reloads after a code edit (or a container stops), Scire stops claiming new jobs, waits up to 30 seconds for in-flight ones to finish, then exits. This prevents Claude/OpenAI calls from being killed mid-fetch and billed without a result — important during iterative development. A second signal within the drain window forces immediate exit; any job that exceeds the window is reset to `pending` on next startup and re-run from scratch.

## Heartbeat (self-healing)

A background heartbeat (`src/services/heartbeat.ts`) ticks every `HEARTBEAT_INTERVAL_SEC` seconds (default `120`, set to `0` to disable) and walks a fixed set of non-destructive checks:

| Check | What it does |
|---|---|
| Orphan `processing` jobs | Resets to `pending` if `updated_at` hasn't moved in >15 min. Catches workers that hung on a fetch after the queue's own startup orphan-reset has already run. |
| Orphan OCR pages | Finds pages at `pending` whose document is past ingest but whose OCR jobs are gone (hit max-retries). Queues per-page OCR with `force=true`. |
| Docs stuck at `ingested` | If every page is past `pending` but the doc never advanced, moves it to `ocr_done` and queues `bates_extract`. |
| Cases awaiting case-wide validation | Queues `case_bates_validate` for cases whose docs are all `bates_validated` but whose case status hasn't flipped to `passed`. |
| Stale `failed` queue rows | Deletes rows older than 1 hour — keeps the Jobs UI clean. |
| Errored documents | **Auto-retries** small code-error docs (<200 MB, not `bates_failed`) up to 3 times — catches errors from old code that a new deploy has fixed (e.g. encrypted PDFs after qpdf landed). **Logs a warning** for large files and `bates_failed` docs so they're visible on the Logs page without SSH, but doesn't auto-reprocess (OOM risk / needs human judgment). |
| Memory snapshot | Logs RSS, heap, external, and buffer memory on every tick for production visibility. |

What it **won't** do: manual data overrides (Bates corrections, validation bypasses), destructive ops, concurrency changes, or process restarts — those still need human judgment. Per-tick action cap of 100 so a pathological condition can't snowball.

Every remediation logs a structured `[heartbeat] …` line visible on the Logs page.

### When the heartbeat can't fix it

For stuck states the heartbeat deliberately won't touch (Bates quality failures, OOM on large files, corrupted Bates sequences, case-level status mismatches, etc.), see **[docs/QUEUE-FIX.md](docs/QUEUE-FIX.md)** — an operator runbook with symptom → diagnosis → fix for each known failure pattern, plus SQL diagnostics and an API cheat sheet.

## Contributing

See [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md) for local setup, the
branch/PR workflow, and the test bar. Security issues:
[docs/SECURITY.md](docs/SECURITY.md).

## License

Copyright © 2026 Ruarri Rogan and Peter MacRobert.

Scire is licensed under the **GNU Affero General Public License
v3.0** (AGPL-3.0). See [LICENSE](LICENSE). Network use is
distribution under the AGPL: if you run a modified version as a
hosted service, you must make your source available to its users.
