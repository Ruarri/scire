// PDF page operations backed by qpdf CLI.
//
// Previous versions used pdf-lib to parse entire PDFs into
// V8 heap — a 610 MB file became ~1.5 GB of JS objects
// just to slice a few pages. qpdf does the same work by
// streaming the file with near-zero memory (<10 MB), so
// OOM on large medical-records PDFs is no longer an issue
// regardless of concurrency.
//
// The flow:
//   1. Download the full PDF once per document → disk cache
//   2. qpdf --show-npages for page count (ingest)
//   3. qpdf --pages for per-batch page slicing (OCR, retry)
//   4. Delete the cached file when all OCR is done
//
// No pdf-lib, no shared-parse cache, no LRU, no
// OCR_CONCURRENCY distinction. Every job is cheap.

import { execFile } from "node:child_process";
import {
  writeFile,
  readFile,
  mkdir,
  rm,
  rename,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { logger } from "./logger.js";

const execFileP = promisify(execFile);

// Max file size that handleDocument loads fully into memory
// for the initial download. Above this, batch sizes shrink.
export const MAX_INMEMORY_SIZE = 50 * 1024 * 1024;

// ── File-based PDF cache ─────────────────────────────
//
// Each document's source PDF is downloaded once to disk.
// Subsequent page slices (OCR batches, bates-retry) run
// qpdf against the cached file — no re-download, no V8
// heap allocation, concurrent readers are safe.

const CACHE_DIR = join(
  process.env.DATA_DIR || tmpdir(),
  "pdf-cache"
);

// Promise-dedup map so concurrent first-callers for the
// same doc share one download rather than racing.
const downloadPromises = new Map<
  string,
  Promise<string>
>();

// Download semaphore — limits how many PDFs are buffered
// in memory simultaneously. Each download holds the full
// file as an ArrayBuffer until it's written to disk; at
// concurrency 50, that could mean 50 × 50 MB = 2.5 GB of
// download buffers alone. The semaphore gates new downloads
// while letting qpdf slicing (which needs zero memory)
// proceed at full concurrency.
const MAX_CONCURRENT_DOWNLOADS = parseInt(
  process.env.MAX_CONCURRENT_DOWNLOADS || "3",
  10
);
let activeDownloads = 0;
const downloadWaiters: Array<() => void> = [];

async function acquireDownloadSlot(): Promise<void> {
  if (activeDownloads < MAX_CONCURRENT_DOWNLOADS) {
    activeDownloads++;
    return;
  }
  return new Promise((resolve) => {
    downloadWaiters.push(() => {
      activeDownloads++;
      resolve();
    });
  });
}

function releaseDownloadSlot(): void {
  activeDownloads--;
  const next = downloadWaiters.shift();
  if (next) next();
}

export function cachedPath(documentId: string): string {
  return join(CACHE_DIR, `${documentId}.pdf`);
}

// Check if a PDF is cached on disk without triggering
// a download. Returns the path if cached, null otherwise.
export async function getPdfPath(
  documentId: string
): Promise<string | null> {
  const path = cachedPath(documentId);
  try {
    await access(path);
    return path;
  } catch {
    return null;
  }
}

// Ensure the document's PDF is on disk. First caller
// downloads + decrypts; concurrent callers await the same
// promise. Returns the absolute path to the cached file.
export async function ensurePdfOnDisk(
  documentId: string,
  downloadBytes: () => Promise<ArrayBuffer>
): Promise<string> {
  const path = cachedPath(documentId);

  // Fast path: file already cached from a prior job
  try {
    await access(path);
    return path;
  } catch {
    // Not cached yet — download below
  }

  // Dedup concurrent downloads for the same doc
  const existing = downloadPromises.get(documentId);
  if (existing) return existing;

  const promise = (async () => {
    try {
      await mkdir(CACHE_DIR, { recursive: true });
      // Gate the download so at most N files are buffered
      // in memory at once. Jobs that need to slice pages
      // from an already-cached doc skip this entirely.
      await acquireDownloadSlot();
      let bytes: ArrayBuffer;
      try {
        bytes = await downloadBytes();
      } catch (err) {
        releaseDownloadSlot();
        throw err;
      }
      const tmpPath = path + ".partial";
      await writeFile(tmpPath, new Uint8Array(bytes));

      // Always run qpdf --decrypt. On unencrypted files
      // it's a fast copy (~100 ms); on encrypted ones
      // (common in Bates-stamped productions) it strips
      // the /Encrypt dict so downstream never sees it.
      const decPath = path + ".dec";
      try {
        await execFileP("qpdf", [
          "--decrypt",
          "--no-warn",
          tmpPath,
          decPath,
        ]);
        await rm(tmpPath, { force: true });
        await rename(decPath, path);
      } catch {
        // qpdf can fail on truly broken PDFs — fall
        // back to the raw download (pdf might still
        // work if it's not actually encrypted, just
        // malformed in a way qpdf dislikes).
        await rename(tmpPath, path);
      }

      releaseDownloadSlot();

      const mb = (bytes.byteLength / 1024 / 1024).toFixed(
        1
      );
      logger.info(
        `[pdf-cache] Downloaded ${documentId} (${mb} MB)`
      );
      return path;
    } catch (err) {
      downloadPromises.delete(documentId);
      throw err;
    }
  })();

  downloadPromises.set(documentId, promise);
  return promise;
}

// Delete the cached PDF for a document. Called from
// checkOcrComplete when all pages are done, and from
// heartbeat for stale cache cleanup.
export async function evictPdfFromDisk(
  documentId: string
): Promise<void> {
  downloadPromises.delete(documentId);
  const path = cachedPath(documentId);
  await rm(path, { force: true });
  logger.info(`[pdf-cache] Evicted ${documentId}`);
}

// Delete the entire cache directory. Called during
// graceful shutdown so temp files don't accumulate.
export async function cleanupPdfCache(): Promise<void> {
  await rm(CACHE_DIR, { recursive: true, force: true });
}

// ── Page operations via qpdf ─────────────────────────

// Get the number of pages in a PDF on disk. Uses qpdf's
// lightweight xref-only parser — no content streams loaded.
export async function getPdfPageCount(
  pdfPath: string
): Promise<number> {
  const { stdout } = await execFileP("qpdf", [
    "--show-npages",
    pdfPath,
  ]);
  const n = parseInt(stdout.trim(), 10);
  if (isNaN(n) || n < 0) {
    throw new Error(
      `qpdf --show-npages returned "${stdout.trim()}" for ${pdfPath}`
    );
  }
  return n;
}

// Extract a range of pages from a PDF into a new, minimal
// PDF. Returns the raw bytes of the extracted file. Uses
// qpdf --pages which streams the input — memory stays
// under 10 MB even on 600+ MB source files.
export async function extractPdfPages(
  pdfPath: string,
  startPage: number,
  endPage: number
): Promise<Uint8Array> {
  const outPath = pdfPath + `.pp${startPage}-${endPage}`;
  try {
    await execFileP("qpdf", [
      pdfPath,
      "--pages",
      ".",
      `${startPage}-${endPage}`,
      "--",
      outPath,
    ]);
    return await readFile(outPath);
  } finally {
    await rm(outPath, { force: true });
  }
}

// Render a single page of a PDF as a JPEG image.
// Uses pdftoppm (poppler) — streams the page without
// loading the entire PDF into memory. JPEG keeps
// photograph-heavy pages under the 1MB MCP limit.
// 150 DPI balances readability with file size.
export async function renderPageAsImage(
  pdfPath: string,
  pageNumber: number,
  opts: { dpi?: number; format?: "png" | "jpeg" } = {}
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const dpi = opts.dpi ?? 150;
  const fmt = opts.format ?? "jpeg";
  const ext = fmt === "jpeg" ? "jpg" : "png";
  const outPrefix =
    pdfPath + `.pageimg-${pageNumber}`;
  const outFile = `${outPrefix}.${ext}`;
  try {
    const args = [
      fmt === "jpeg" ? "-jpeg" : "-png",
      "-r", String(dpi),
      "-f", String(pageNumber),
      "-l", String(pageNumber),
      "-singlefile",
    ];
    if (fmt === "jpeg") {
      args.push("-jpegopt", "quality=80");
    }
    args.push(pdfPath, outPrefix);
    await execFileP("pdftoppm", args);
    return {
      bytes: await readFile(outFile),
      mimeType: fmt === "jpeg"
        ? "image/jpeg"
        : "image/png",
    };
  } finally {
    await rm(outFile, { force: true });
  }
}

// ── Encoding ─────────────────────────────────────────

// Convert bytes to base64 string, chunked to avoid call
// stack overflow on large files.
export function pdfToBase64(
  pdfBytes: Uint8Array | ArrayBuffer
): string {
  const bytes =
    pdfBytes instanceof ArrayBuffer
      ? new Uint8Array(pdfBytes)
      : pdfBytes;

  const CHUNK = 32768;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    parts.push(String.fromCharCode(...slice));
  }
  return btoa(parts.join(""));
}
