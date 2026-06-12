// Tests for the qpdf-backed PDF operations.
//
// No privileged case materials — test PDFs are generated in
// beforeAll using pdf-lib (still a dep, just not used in the
// production pipeline). Each test runs against the generated
// fixture, verifying page counts, page slicing, caching, and
// base64 encoding.

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { writeFile, rm, mkdir, readFile, access } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PDFDocument } from "pdf-lib";
import {
  getPdfPageCount,
  extractPdfPages,
  ensurePdfOnDisk,
  evictPdfFromDisk,
  pdfToBase64,
} from "../src/services/pdf.js";

// ── Fixture: 10-page PDF with text on each page ──────

const FIXTURE_DIR = join(tmpdir(), "scire-test-fixtures");
const FIXTURE_PDF = join(FIXTURE_DIR, "test-10page.pdf");

beforeAll(async () => {
  await mkdir(FIXTURE_DIR, { recursive: true });
  const doc = await PDFDocument.create();
  for (let i = 1; i <= 10; i++) {
    const page = doc.addPage([200, 100]);
    page.drawText(`Test page ${i}`, { x: 10, y: 40 });
  }
  const bytes = await doc.save();
  await writeFile(FIXTURE_PDF, bytes);
});

afterAll(async () => {
  await rm(FIXTURE_DIR, { recursive: true, force: true });
  // Clean up any cached files from ensurePdfOnDisk tests
  await evictPdfFromDisk("test-doc-001");
  await evictPdfFromDisk("test-doc-002");
});

// ── getPdfPageCount ──────────────────────────────────

describe("getPdfPageCount", () => {
  it("returns correct page count for a 10-page PDF", async () => {
    const count = await getPdfPageCount(FIXTURE_PDF);
    expect(count).toBe(10);
  });

  it("throws on a non-existent file", async () => {
    await expect(
      getPdfPageCount("/tmp/nonexistent.pdf")
    ).rejects.toThrow();
  });
});

// ── extractPdfPages ──────────────────────────────────

describe("extractPdfPages", () => {
  it("extracts a single page", async () => {
    const bytes = await extractPdfPages(FIXTURE_PDF, 3, 3);
    expect(bytes.length).toBeGreaterThan(0);
    // Write to temp and verify page count = 1
    const tmpOut = join(FIXTURE_DIR, "single.pdf");
    await writeFile(tmpOut, bytes);
    const count = await getPdfPageCount(tmpOut);
    expect(count).toBe(1);
  });

  it("extracts a range of pages", async () => {
    const bytes = await extractPdfPages(FIXTURE_PDF, 2, 5);
    const tmpOut = join(FIXTURE_DIR, "range.pdf");
    await writeFile(tmpOut, bytes);
    const count = await getPdfPageCount(tmpOut);
    expect(count).toBe(4);
  });

  it("extracts the last page", async () => {
    const bytes = await extractPdfPages(
      FIXTURE_PDF,
      10,
      10
    );
    const tmpOut = join(FIXTURE_DIR, "last.pdf");
    await writeFile(tmpOut, bytes);
    const count = await getPdfPageCount(tmpOut);
    expect(count).toBe(1);
  });

  it("extracts all pages", async () => {
    const bytes = await extractPdfPages(
      FIXTURE_PDF,
      1,
      10
    );
    const tmpOut = join(FIXTURE_DIR, "all.pdf");
    await writeFile(tmpOut, bytes);
    const count = await getPdfPageCount(tmpOut);
    expect(count).toBe(10);
  });
});

// ── ensurePdfOnDisk / evictPdfFromDisk ───────────────

describe("ensurePdfOnDisk", () => {
  it("downloads once and caches on disk", async () => {
    let downloadCount = 0;
    const fixtureBytes = await readFile(FIXTURE_PDF);
    const downloadFn = async () => {
      downloadCount++;
      return fixtureBytes.buffer.slice(
        fixtureBytes.byteOffset,
        fixtureBytes.byteOffset + fixtureBytes.byteLength
      );
    };

    const path1 = await ensurePdfOnDisk(
      "test-doc-001",
      downloadFn
    );
    expect(downloadCount).toBe(1);

    // Second call should return the same path without
    // downloading again
    const path2 = await ensurePdfOnDisk(
      "test-doc-001",
      downloadFn
    );
    expect(path2).toBe(path1);
    expect(downloadCount).toBe(1);

    // The cached file should be a valid PDF
    const count = await getPdfPageCount(path1);
    expect(count).toBe(10);
  });

  it("concurrent callers share one download", async () => {
    let downloadCount = 0;
    const fixtureBytes = await readFile(FIXTURE_PDF);
    const downloadFn = async () => {
      downloadCount++;
      // Simulate network delay
      await new Promise((r) => setTimeout(r, 50));
      return fixtureBytes.buffer.slice(
        fixtureBytes.byteOffset,
        fixtureBytes.byteOffset + fixtureBytes.byteLength
      );
    };

    // Fire 5 concurrent calls — only 1 should download
    const results = await Promise.all([
      ensurePdfOnDisk("test-doc-002", downloadFn),
      ensurePdfOnDisk("test-doc-002", downloadFn),
      ensurePdfOnDisk("test-doc-002", downloadFn),
      ensurePdfOnDisk("test-doc-002", downloadFn),
      ensurePdfOnDisk("test-doc-002", downloadFn),
    ]);

    expect(downloadCount).toBe(1);
    // All paths should be identical
    const unique = new Set(results);
    expect(unique.size).toBe(1);
  });
});

describe("evictPdfFromDisk", () => {
  it("removes the cached file", async () => {
    const fixtureBytes = await readFile(FIXTURE_PDF);
    const path = await ensurePdfOnDisk(
      "test-doc-evict",
      async () =>
        fixtureBytes.buffer.slice(
          fixtureBytes.byteOffset,
          fixtureBytes.byteOffset + fixtureBytes.byteLength
        )
    );
    // File exists
    await access(path);

    await evictPdfFromDisk("test-doc-evict");

    // File should be gone
    await expect(access(path)).rejects.toThrow();
  });
});

// ── pdfToBase64 ──────────────────────────────────────

describe("pdfToBase64", () => {
  it("produces valid base64 that decodes back", async () => {
    const bytes = await readFile(FIXTURE_PDF);
    const b64 = pdfToBase64(bytes);
    expect(b64.length).toBeGreaterThan(0);

    // Decode and compare
    const decoded = Buffer.from(b64, "base64");
    expect(decoded.length).toBe(bytes.length);
    expect(decoded.equals(bytes)).toBe(true);
  });
});
