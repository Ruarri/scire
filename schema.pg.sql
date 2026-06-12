-- Scire database schema for PostgreSQL.
--
-- This is a port of schema.sql + the ALTER TABLE migrations
-- in src/db.ts + the job_queue CREATE from src/queue.ts —
-- consolidated into a single idempotent schema so a fresh
-- Postgres gets everything in one shot.
--
-- Timestamps are stored as TEXT rather than TIMESTAMPTZ so
-- the app layer doesn't have to branch on "is this a Date
-- or a string" when pg/sqlite behave differently. Default
-- value is wrapped in to_char so the on-disk format matches
-- sqlite's `YYYY-MM-DD HH:MM:SS` (UTC), which the existing
-- code already relies on when constructing Date objects.
--
-- 0/1 boolean-flag columns stay as INTEGER for portability
-- between backends, keeping the queries identical.

-- A helper so every CREATE TABLE's default-now matches the
-- sqlite `datetime('now')` text format.
CREATE OR REPLACE FUNCTION scire_now_text()
RETURNS TEXT LANGUAGE SQL AS $$
  SELECT to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS');
$$;

-- Cases represent a legal matter with a Google Drive folder
CREATE TABLE IF NOT EXISTS cases (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT,
  google_drive_folder_id TEXT NOT NULL,
  bates_prefix TEXT DEFAULT 'D',
  status TEXT NOT NULL DEFAULT 'active',
  bates_validation_status TEXT DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT scire_now_text(),
  updated_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- Documents — individual files pulled from Drive
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  google_drive_file_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT,
  file_size INTEGER,
  page_count INTEGER,
  status TEXT NOT NULL DEFAULT 'pending',
  -- pending | queued | processing | completed | error
  error_message TEXT,
  document_type TEXT,
  summary TEXT,
  pipeline_stage TEXT NOT NULL DEFAULT 'pending',
  -- pending | ingested | ocr_done | bates_done | bates_validated | ready
  document_date TEXT,
  author TEXT,
  google_drive_modified_at TEXT,
  file_checksum TEXT,
  processed_at TEXT,
  validation_notes TEXT,
  has_bates_range INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT scire_now_text(),
  updated_at TEXT NOT NULL DEFAULT scire_now_text(),
  UNIQUE(case_id, google_drive_file_id)
);

-- Pages — individual page rows under each document
CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_number INTEGER NOT NULL,
  bates_number TEXT,
  bates_prefix TEXT,
  bates_seq INTEGER,
  extracted_text TEXT,
  has_bates_number INTEGER NOT NULL DEFAULT 0,
  bates_flagged INTEGER NOT NULL DEFAULT 0,
  bates_confidence REAL,
  pipeline_stage TEXT NOT NULL DEFAULT 'pending',
  -- pending | ocr_done | bates_done | validated | canonical
  ocr_model TEXT,
  is_canonical INTEGER NOT NULL DEFAULT 0,
  canonical_reason TEXT,
  ocr_confidence REAL,
  status TEXT NOT NULL DEFAULT 'pending',
  -- pending | processing | completed | error
  error_message TEXT,
  created_at TEXT NOT NULL DEFAULT scire_now_text(),
  updated_at TEXT NOT NULL DEFAULT scire_now_text(),
  UNIQUE(document_id, page_number)
);

-- Timeline events extracted per-document
CREATE TABLE IF NOT EXISTS timeline_events (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  event_date TEXT,
  event_time TEXT,
  event_location TEXT,
  event_description TEXT NOT NULL,
  notes TEXT,
  individuals TEXT,
  document_type TEXT,
  bates_references TEXT,
  source_page_numbers TEXT,
  created_at TEXT NOT NULL DEFAULT scire_now_text(),
  updated_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- Case overview — versioned narrative summary (append-only)
CREATE TABLE IF NOT EXISTS case_overviews (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  -- 'generated' | 'manual'
  model TEXT,
  document_count INTEGER,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- Aggregated case-level merged timeline
CREATE TABLE IF NOT EXISTS case_timeline (
  id TEXT PRIMARY KEY,
  case_id TEXT NOT NULL REFERENCES cases(id) ON DELETE CASCADE,
  version TEXT NOT NULL DEFAULT '',
  event_date TEXT,
  event_time TEXT,
  event_location TEXT,
  summary TEXT NOT NULL,
  notes TEXT,
  individuals TEXT,
  document_type TEXT,
  bates_references TEXT,
  source_event_ids TEXT,
  is_merged INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- Per-write Bates audit trail
CREATE TABLE IF NOT EXISTS bates_history (
  id TEXT PRIMARY KEY,
  document_id TEXT NOT NULL,
  page_number INTEGER NOT NULL,
  source TEXT NOT NULL,
  -- 'ocr' | 'bates_extract' | 'retry' | 'text_sweep'
  --   | 'inference' | 'dupe_clear' | 'contiguity_clear'
  --   | 'bulk_offset_clear' | 'offset_correct'
  --   | 'manual' | 'forensic'
  previous_bates_number TEXT,
  previous_bates_seq INTEGER,
  new_bates_number TEXT,
  new_bates_seq INTEGER,
  confidence REAL,
  model TEXT,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- Idempotency tracking for long-running jobs
CREATE TABLE IF NOT EXISTS processing_jobs (
  id TEXT PRIMARY KEY,
  job_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  checksum TEXT,
  force INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  started_at TEXT,
  completed_at TEXT,
  created_at TEXT NOT NULL DEFAULT scire_now_text(),
  updated_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- Key-value settings (OAuth tokens, dedup cache, etc.)
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- MCP API keys — named, revocable bearer tokens for
-- the read-only MCP API surface. key_hash is used for
-- auth validation; key_value is stored so admins can
-- view it in Settings.
CREATE TABLE IF NOT EXISTS mcp_api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  key_value TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- Job queue (matches src/queue.ts CREATE)
CREATE TABLE IF NOT EXISTS job_queue (
  id TEXT PRIMARY KEY,
  queue TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  run_after TEXT NOT NULL DEFAULT scire_now_text(),
  created_at TEXT NOT NULL DEFAULT scire_now_text(),
  updated_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- Application log — autoincrement via BIGSERIAL
CREATE TABLE IF NOT EXISTS app_log (
  id BIGSERIAL PRIMARY KEY,
  level TEXT NOT NULL DEFAULT 'info',
  source TEXT,
  message TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL DEFAULT scire_now_text()
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_documents_case_id
  ON documents(case_id);
CREATE INDEX IF NOT EXISTS idx_documents_status
  ON documents(status);
CREATE INDEX IF NOT EXISTS idx_documents_gdrive_file
  ON documents(google_drive_file_id);
CREATE INDEX IF NOT EXISTS idx_documents_pipeline_stage
  ON documents(case_id, pipeline_stage);

CREATE INDEX IF NOT EXISTS idx_pages_document_id
  ON pages(document_id);
CREATE INDEX IF NOT EXISTS idx_pages_bates
  ON pages(bates_prefix, bates_seq);
CREATE INDEX IF NOT EXISTS idx_pages_flagged
  ON pages(bates_flagged) WHERE bates_flagged = 1;
CREATE INDEX IF NOT EXISTS idx_pages_pipeline_stage
  ON pages(document_id, pipeline_stage);

CREATE INDEX IF NOT EXISTS idx_timeline_case_date
  ON timeline_events(case_id, event_date);
CREATE INDEX IF NOT EXISTS idx_timeline_document
  ON timeline_events(document_id);

CREATE INDEX IF NOT EXISTS idx_case_overviews_case
  ON case_overviews(case_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_case_timeline_case_date
  ON case_timeline(case_id, event_date);

CREATE INDEX IF NOT EXISTS idx_bates_history_page
  ON bates_history(document_id, page_number, created_at);

CREATE INDEX IF NOT EXISTS idx_jobs_type_target
  ON processing_jobs(job_type, target_id);
CREATE INDEX IF NOT EXISTS idx_jobs_status
  ON processing_jobs(status);

CREATE INDEX IF NOT EXISTS idx_job_queue_status
  ON job_queue(queue, status);

CREATE INDEX IF NOT EXISTS idx_app_log_created
  ON app_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_app_log_level
  ON app_log(level);
