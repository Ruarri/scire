import { D1Like } from "./db.js";

// Queue interface — implemented by Postgres-backed
// job_queue table (see src/queue.ts)
export interface QueueSender {
  send(msg: unknown): Promise<void>;
}

export interface Env {
  DB: D1Like;
  SYNC_QUEUE: QueueSender;
  DOCUMENT_QUEUE: QueueSender;
  PAGE_QUEUE: QueueSender;
  TIMELINE_QUEUE: QueueSender;
  NOTIFICATION_QUEUE: QueueSender;
  BASIC_AUTH_USER: string;
  BASIC_AUTH_PASS: string;
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  ANTHROPIC_API_KEY: string;
  OPENAI_API_KEY: string;
  RESEND_API_KEY?: string;
  NOTIFICATION_EMAIL?: string;
}

// Database row types
export interface CaseRow {
  id: string;
  name: string;
  description: string | null;
  google_drive_folder_id: string;
  bates_prefix: string;
  status: string;
  created_at: string;
  updated_at: string;
}

export interface DocumentRow {
  id: string;
  case_id: string;
  google_drive_file_id: string;
  filename: string;
  mime_type: string | null;
  file_size: number | null;
  page_count: number | null;
  status: string;
  error_message: string | null;
  document_type: string | null;
  summary: string | null;
  pipeline_stage: string;
  document_date: string | null;
  author: string | null;
  google_drive_modified_at: string | null;
  file_checksum: string | null;
  processed_at: string | null;
  validation_notes: string | null;
  has_bates_range: number;
  created_at: string;
  updated_at: string;
}

export interface PageRow {
  id: string;
  document_id: string;
  page_number: number;
  bates_number: string | null;
  bates_prefix: string | null;
  bates_seq: number | null;
  extracted_text: string | null;
  has_bates_number: number;
  bates_flagged: number;
  ocr_confidence: number | null;
  pipeline_stage: string;
  ocr_model: string | null;
  is_canonical: number;
  canonical_reason: string | null;
  status: string;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}


// Queue message types
export interface SyncMessage {
  type: "sync";
  caseId: string;
  force?: boolean;
}

export interface DocumentMessage {
  type: "document";
  documentId: string;
  force?: boolean;
}

export interface TimelineMessage {
  type: "timeline";
  documentId: string;
  force?: boolean;
}

export interface NotificationMessage {
  type: "notification";
  caseId: string;
  documentIds: string[];
  eventType: "documents_processed" | "timeline_updated";
}

export interface SummaryMessage {
  type: "summary";
  documentId: string;
  force?: boolean;
}

export interface CaseTimelineMessage {
  type: "case_timeline";
  caseId: string;
  documentId: string;
  version: string;
  order: number;
}

export interface OcrMessage {
  type: "ocr";
  documentId: string;
  startPage: number;
  endPage: number;
  model?: "gpt-5.4-mini" | "gpt-5.4" | "gpt-4.1-mini" | "gpt-4.1";
  batesFormatDescription?: string;
  force?: boolean;
}

export interface BatesExtractMessage {
  type: "bates_extract";
  documentId: string;
  force?: boolean;
}

export interface BatesRetryMessage {
  type: "bates_retry";
  documentId: string;
  pageNumber: number;
}

export interface DocBatesValidateMessage {
  type: "doc_bates_validate";
  documentId: string;
  revalidate?: boolean;
  force?: boolean;
}

export interface CaseBatesValidateMessage {
  type: "case_bates_validate";
  caseId: string;
  force?: boolean;
}

export interface MergeTimelineMessage {
  type: "merge_timeline";
  caseId: string;
  version: string;
}

export interface DedupIndividualsMessage {
  type: "dedup_individuals";
  caseId: string;
  version: string;
}

export interface CaseOverviewMessage {
  type: "case_overview";
  caseId: string;
}

export interface ClassifyDocumentMessage {
  type: "classify_document";
  documentId: string;
  force?: boolean;
}

export interface CaseOverviewRow {
  id: string;
  case_id: string;
  content: string;
  source: string;
  model: string | null;
  document_count: number | null;
  notes: string | null;
  created_at: string;
}

export type QueueMessage =
  | SyncMessage
  | DocumentMessage
  | OcrMessage
  | BatesExtractMessage
  | BatesRetryMessage
  | DocBatesValidateMessage
  | CaseBatesValidateMessage
  | TimelineMessage
  | SummaryMessage
  | CaseTimelineMessage
  | MergeTimelineMessage
  | DedupIndividualsMessage
  | CaseOverviewMessage
  | ClassifyDocumentMessage
  | NotificationMessage;

// Google Drive types
export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  size: string;
  modifiedTime: string;
  md5Checksum?: string;
}

// Claude analysis results
export interface OcrResult {
  pageNumber: number;
  extractedText: string;
  ocrConfidence: number;
  batesNumber: string | null;
  batesSeq: number | null;
}

export interface BatesResult {
  pageNumber: number;
  batesNumber: string | null;
  batesPrefix: string | null;
  batesSeq: number | null;
}

export interface TimelineEvent {
  date: string | null;
  time: string | null;
  location: string | null;
  description: string;
  notes: string | null;
  individuals: string | null;
  documentType: string | null;
  batesReferences: string | null;
  sourcePageNumbers: number[];
}
