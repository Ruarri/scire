// Tests for Bates validation logic:
// - Filename offset parsing (brackets, years, ranges)
// All filenames below are synthetic.

import { describe, it, expect } from "vitest";

// ── Filename offset parsing ──────────────────────────
// Replicate the logic from doc-bates-validate.ts to
// test filename → offset extraction in isolation.

function parseFilenameOffset(filename: string): {
  offset: number | null;
  source: string;
} {
  // Bracketed range: [4343-4345]
  const bracketRange = filename.match(
    /\[(\d{4,6})[-–](\d{4,6})\]/
  );
  const bracketSingle = filename.match(
    /\[(\d{4,6})\]/
  );

  if (bracketRange) {
    const n = parseInt(bracketRange[1], 10);
    return {
      offset: n - 1,
      source: `bracket [${bracketRange[1]}-${bracketRange[2]}]`,
    };
  }
  if (bracketSingle) {
    const n = parseInt(bracketSingle[1], 10);
    return {
      offset: n - 1,
      source: `bracket [${bracketSingle[1]}]`,
    };
  }

  // Leading digits — skip years
  const fnDigits = filename.match(
    /(\d{3,6})\s*[-–]\s*(?:\D.*?)?(\d{3,6})/
  );
  if (fnDigits) {
    const n1 = parseInt(fnDigits[1], 10);
    const isYear =
      n1 >= 2000 && n1 <= 2099 && fnDigits[1].length === 4;
    if (!isYear) {
      return { offset: n1 - 1, source: `leading ${n1}` };
    }
  }

  // Leading standalone number
  const leading = filename.match(/^(\d{3,6})\b/);
  if (leading) {
    const n = parseInt(leading[1], 10);
    const isYear =
      n >= 2000 && n <= 2099 && leading[1].length === 4;
    if (!isYear) {
      return { offset: n - 1, source: `leading ${leading[1]}` };
    }
  }

  // Standalone 6-digit
  const inline6 = filename.match(/\b(\d{6})\b/);
  if (inline6) {
    const n = parseInt(inline6[1], 10);
    return { offset: n - 1, source: `inline ${inline6[1]}` };
  }

  return { offset: null, source: "none" };
}

describe("filename offset parsing", () => {
  it("parses bracketed range [0500-0502]", () => {
    const r = parseFilenameOffset(
      "0500 2023-6315 [0500-0502].pdf"
    );
    expect(r.offset).toBe(499);
    expect(r.source).toContain("bracket");
  });

  it("parses single bracket [0805]", () => {
    const r = parseFilenameOffset(
      "0805 Status Report [0805].pdf"
    );
    expect(r.offset).toBe(804);
  });

  it("parses prefixed range (start wins)", () => {
    const r = parseFilenameOffset(
      "ACME DEF 000004 - ACME DEF 000220 RECORDS.pdf"
    );
    expect(r.offset).toBe(3);
  });

  it("parses simple numeric range", () => {
    const r = parseFilenameOffset(
      "0410-0915 _ County Court.pdf"
    );
    expect(r.offset).toBe(409);
  });

  it("parses single-prefix range", () => {
    const r = parseFilenameOffset(
      "ACME DEF 000300 - 000360.pdf"
    );
    expect(r.offset).toBe(299);
  });

  it("skips year 2023 in case number (uses bracket)", () => {
    const r = parseFilenameOffset(
      "0500 2023-6315 [0500-0502].pdf"
    );
    // Should use bracket, not the year
    expect(r.offset).toBe(499);
  });

  it("skips year 2023 without brackets", () => {
    const r = parseFilenameOffset(
      "2023-7258 Closing Report.pdf"
    );
    // 2023 is a year — should not be treated as Bates
    expect(r.offset).toBeNull();
  });

  it("skips year 2019 in case number", () => {
    const r = parseFilenameOffset(
      "2019-1234 Some Filing.pdf"
    );
    expect(r.offset).toBeNull();
  });

  it("parses ACME MED. range", () => {
    const r = parseFilenameOffset(
      "ACME MED. 0001 - ACME MED. 0900.pdf"
    );
    // 0001 is 4 digits, not a year
    expect(r.offset).toBe(0);
  });

  it("parses 6-digit inline number", () => {
    const r = parseFilenameOffset(
      "ACME 000620 INTAKE.pdf"
    );
    expect(r.offset).toBe(619);
    expect(r.source).toContain("inline");
  });

  it("returns null for no hint", () => {
    const r = parseFilenameOffset(
      "Production Letter.pdf"
    );
    expect(r.offset).toBeNull();
  });

  it("prefers bracket over leading digits", () => {
    const r = parseFilenameOffset(
      "0640 Summary [0640-0663].pdf"
    );
    expect(r.offset).toBe(639);
    expect(r.source).toContain("bracket");
  });

  it("handles short leading range", () => {
    const r = parseFilenameOffset(
      "0210 - 0215 SHIFT LOG 03.04.24.pdf"
    );
    expect(r.offset).toBe(209);
  });

  it("parses leading standalone number", () => {
    const r = parseFilenameOffset(
      "0150 03.07.24 Search Log.pdf"
    );
    expect(r.offset).toBe(149);
    expect(r.source).toContain("leading");
  });

  it("parses leading 4-digit non-year", () => {
    const r = parseFilenameOffset(
      "0805 Status Report.pdf"
    );
    expect(r.offset).toBe(804);
  });

  it("skips leading year", () => {
    const r = parseFilenameOffset(
      "2023 Annual Report.pdf"
    );
    expect(r.offset).toBeNull();
  });

  it("leading range beats inline prefix", () => {
    const r = parseFilenameOffset(
      "0500 - ACME 000620 INTAKE.pdf"
    );
    expect(r.offset).toBe(499);
  });
});
