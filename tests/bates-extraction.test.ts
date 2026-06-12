// Tests for Bates number extraction from page text.
// All page text below is synthetic — fabricated form
// layouts, numbers, and OCR noise that exercise the
// extraction logic without reproducing any real document.

import { describe, it, expect } from "vitest";

// Local extraction function — what the code SHOULD do
// before sending to the API. Extract candidate Bates
// numbers from the first/last lines of page text.
function findBatesCandidates(text: string): string[] {
  const candidates: string[] = [];
  // Check first 200 chars
  const first = text.slice(0, 200);
  // Check last 200 chars
  const last = text.slice(-200);

  const edges = first + "\n" + last;

  // Match 6-digit numbers (the standard Bates format)
  const sixDigit = edges.match(/\b\d{6}\b/g);
  if (sixDigit) candidates.push(...sixDigit);

  // Match CONFIDENTIAL + 6-digit
  const confMatch = edges.match(
    /CONFIDENTIAL\s+(\d{6})/gi
  );
  if (confMatch) {
    for (const m of confMatch) {
      const num = m.match(/\d{6}/);
      if (num) candidates.push(num[0]);
    }
  }

  return [...new Set(candidates)];
}

// What we actually send to the API — must include
// both the start AND end of the text
function prepareTextForBatesExtraction(
  text: string
): string {
  const first = text.slice(0, 300);
  const last = text.slice(-300);
  if (text.length <= 600) return text;
  return first + "\n...\n" + last;
}

describe("findBatesCandidates", () => {
  it("finds 6-digit Bates at end of text", () => {
    const text =
      "FORM 100 (1/20) ACME RECORDS DIVISION\n" +
      "lots of content here\n" +
      "File Copy - Retain in Folder\n" +
      "000412";
    const candidates = findBatesCandidates(text);
    expect(candidates).toContain("000412");
  });

  it("finds 6-digit Bates at start of text", () => {
    const text =
      "000118\nACME RECORDS DIVISION\n" +
      "INTAKE ASSESSMENT FORM\n" +
      "more content...";
    const candidates = findBatesCandidates(text);
    expect(candidates).toContain("000118");
  });

  it("finds CONFIDENTIAL + 6-digit at end", () => {
    const text =
      "Some record content\n" +
      "Notes:\n" +
      "CONFIDENTIAL 000533";
    const candidates = findBatesCandidates(text);
    expect(candidates).toContain("000533");
  });

  it("finds CONFIDENTIAL + 6-digit at end of long text", () => {
    const text =
      "A".repeat(800) +
      "\nCONFIDENTIAL 000534";
    const candidates = findBatesCandidates(text);
    expect(candidates).toContain("000534");
  });

  it("does NOT pick up DIN numbers", () => {
    const text =
      "DIN 77C0003 some content\n" +
      "more stuff";
    const candidates = findBatesCandidates(text);
    // 77C0003 is not 6 digits — shouldn't match
    expect(candidates).not.toContain("77C0003");
  });

  it("does NOT pick up short page numbers", () => {
    const text =
      "PAGE 252\nsome content\n" +
      "more on page 253\n";
    const candidates = findBatesCandidates(text);
    // 252/253 are not 6 digits
    expect(candidates).not.toContain("252");
    expect(candidates).not.toContain("253");
  });

  it("does NOT pick up form codes like FRM012", () => {
    const text =
      "FRM012 HEARING NOTICE\n" +
      "more content";
    const candidates = findBatesCandidates(text);
    // FRM012 is not a standalone 6-digit number
    expect(
      candidates.every((c) => /^\d{6}$/.test(c))
    ).toBe(true);
  });
});

describe("prepareTextForBatesExtraction", () => {
  it("sends full text for short pages", () => {
    const text = "short page content\n000412";
    const prepared = prepareTextForBatesExtraction(text);
    expect(prepared).toBe(text);
  });

  it("includes both start and end for long pages", () => {
    const text =
      "000118\nstart content\n" +
      "A".repeat(1000) +
      "\nend content\n000412";
    const prepared = prepareTextForBatesExtraction(text);
    expect(prepared).toContain("000118");
    expect(prepared).toContain("000412");
    expect(prepared.length).toBeLessThan(text.length);
  });

  it("includes end of text where Bates stamps live", () => {
    const text =
      "lots of record content\n".repeat(50) +
      "CONFIDENTIAL 000533";
    const prepared = prepareTextForBatesExtraction(text);
    expect(prepared).toContain("CONFIDENTIAL 000533");
  });
});

// Synthetic page samples shaped like real OCR output —
// headers, form noise, and stamps in the usual positions,
// but entirely fabricated.
describe("page samples", () => {
  it("intake form — Bates 000412 at end", () => {
    const text =
      "FORM 100 (1/20)  ACME RECORDS DIVISION\n" +
      "Intake Services\n" +
      "INTAKE ASSESSMENT FORM\n" +
      "a]b content content content\n".repeat(20) +
      "Reviewer Signature/ID #\n" +
      "Original - Case File - Section Divider\n" +
      "Copy - Working File\n\n" +
      "000412";
    const candidates = findBatesCandidates(text);
    expect(candidates).toContain("000412");

    const prepared =
      prepareTextForBatesExtraction(text);
    expect(prepared).toContain("000412");
  });

  it("letterhead page — Bates 000777 at end", () => {
    const text =
      "Legal Aid Office\nINTAKE UNIT\n" +
      "123 Main Street\n" +
      "content".repeat(100) +
      "\nTel.: (555) 010-1234\nFax: (555) 010-1235\n\n000777";
    const candidates = findBatesCandidates(text);
    expect(candidates).toContain("000777");

    const prepared =
      prepareTextForBatesExtraction(text);
    expect(prepared).toContain("000777");
  });

  it("garbled header — Bates 000118 at start", () => {
    const text =
      "000118\nvQ3!x0291 /04/20) ACME RECORDS DIVISION\n" +
      "INCIDENT REPORT FORM\n" +
      "content".repeat(50);
    const candidates = findBatesCandidates(text);
    expect(candidates).toContain("000118");
  });

  it("progress note — CONFIDENTIAL 000533 at end", () => {
    const text =
      "FORM 300 (1/20) ACME RECORDS DIVISION\n" +
      "PROGRESS NOTE\n" +
      "content".repeat(30) +
      "\nContinue entry into next box if necessary.\n" +
      "CONFIDENTIAL 000533";
    const candidates = findBatesCandidates(text);
    expect(candidates).toContain("000533");
  });

  it("incident form with noise — CONFIDENTIAL 000534 at end", () => {
    const text =
      "Ref#: zX4 03142025\n" +
      "content".repeat(10) +
      "\nPage 1 of 2\n/\nCONFIDENTIAL 000534";
    const candidates = findBatesCandidates(text);
    expect(candidates).toContain("000534");
  });
});
