// Bates format detection and local extraction
// Runs before OCR to determine the Bates format for a case

export interface BatesFormatProfile {
  // The zero-padded digit count (typically 6)
  digitCount: number;
  // Range of Bates numbers seen/expected
  minSeq: number;
  maxSeq: number;
  // Example numbers from filenames
  examples: string[];
  // Human-readable description for the OCR prompt
  description: string;
}

// Detect Bates format from document filenames
export function detectBatesFormat(
  filenames: string[]
): BatesFormatProfile | null {
  const ranges: Array<{
    start: number;
    end: number;
  }> = [];

  for (const fn of filenames) {
    // "0210 - 0215 SHIFT LOG.pdf"
    const dashRange = fn.match(
      /^(\d{1,6})\s*[-–]\s*(\d{1,6})/
    );
    if (dashRange) {
      ranges.push({
        start: parseInt(dashRange[1], 10),
        end: parseInt(dashRange[2], 10),
      });
      continue;
    }

    // "[0700-0742]" in filename
    const bracketRange = fn.match(
      /\[(\d{4,6})[-–](\d{4,6})\]/
    );
    if (bracketRange) {
      ranges.push({
        start: parseInt(bracketRange[1], 10),
        end: parseInt(bracketRange[2], 10),
      });
      continue;
    }

    // "[0805]" single page
    const bracketSingle = fn.match(
      /\[(\d{4,6})\]/
    );
    if (bracketSingle) {
      const n = parseInt(bracketSingle[1], 10);
      ranges.push({ start: n, end: n });
      continue;
    }

    // "ACME 000620 INTAKE" or "ACME DEFS 003500"
    const inlineBates = fn.match(
      /\b(\d{6})\b/
    );
    if (inlineBates) {
      const n = parseInt(inlineBates[1], 10);
      ranges.push({ start: n, end: n });
    }
  }

  if (ranges.length === 0) return null;

  const allNums = ranges.flatMap((r) => [
    r.start,
    r.end,
  ]);
  const minSeq = Math.min(...allNums);
  const maxSeq = Math.max(...allNums);

  // Determine digit count — use 6 if max > 9999
  const digitCount = maxSeq > 9999 ? 6 : 6; // always 6

  // Build examples
  const examples = [
    String(minSeq).padStart(digitCount, "0"),
    String(maxSeq).padStart(digitCount, "0"),
  ];
  if (ranges.length > 2) {
    const mid =
      ranges[Math.floor(ranges.length / 2)];
    examples.push(
      String(mid.start).padStart(digitCount, "0")
    );
  }

  const description =
    `Bates stamps are ${digitCount}-digit zero-padded numbers. ` +
    `Known numbers in this case include ${examples.join(", ")} ` +
    `but the range may extend beyond this. ` +
    `They appear as a stamped number in the page margin ` +
    `(usually bottom-right or top), separate from document content. ` +
    `Sometimes preceded by "CONFIDENTIAL". ` +
    `Do NOT confuse with page numbers, form codes (FRM012), ` +
    `case numbers, or DIN numbers.`;

  return {
    digitCount,
    minSeq,
    maxSeq,
    examples,
    description,
  };
}

// Parse a raw Bates string into prefix + zero-padded number.
// E.g. "CONFIDENTIAL 004160" → { prefix: "CONFIDENTIAL", number: "004160", seq: 4160 }
//      "ACME MED. 000600"   → { prefix: "ACME MED.", number: "000600", seq: 600 }
//      "VRG-0000002"        → { prefix: "VRG-", number: "0000002", seq: 2 }
//      "004160"             → { prefix: "", number: "004160", seq: 4160 }
//      null                 → null
//
// Digit width is preserved when ≥6, so 7+-digit productions
// (VRG-0000002) round-trip exactly instead of being truncated
// into the prefix. A trailing dash/underscore separator stays
// on the prefix (VRG-, DEF_XYZ_) so formatBates can rebuild
// the original abutted form.
export function parseBates(
  raw: string | null | undefined
): {
  prefix: string;
  number: string;
  seq: number;
} | null {
  if (!raw) return null;
  const m = raw.match(/^(.*?)(\d{4,8})\s*$/);
  if (!m) return null;
  const prefix = m[1].replace(/\s+$/, "");
  const number =
    m[2].length >= 6 ? m[2] : m[2].padStart(6, "0");
  return {
    prefix,
    number,
    seq: parseInt(m[2], 10),
  };
}

// Format a Bates for display: "D 000416", "VRG-0000002",
// or just "000416". Dash/underscore prefixes abut the digits;
// word prefixes get a separating space.
export function formatBates(
  prefix: string | null | undefined,
  number: string | null | undefined
): string {
  if (!number) return "";
  if (!prefix) return number;
  const sep = /[-_]$/.test(prefix) ? "" : " ";
  return `${prefix}${sep}${number}`;
}

// Build a page reference string. Uses Bates when
// available, falls back to filename + page number.
export function pageRef(
  batesPrefix: string | null | undefined,
  batesNumber: string | null | undefined,
  filename: string,
  pageNumber: number
): string {
  if (batesNumber) {
    return formatBates(batesPrefix, batesNumber);
  }
  const short = filename.replace(/\.pdf$/i, "");
  return `${short} p.${pageNumber}`;
}

// Determine the opening Bates of a plain-text document.
// Text documents carry no page image to OCR, so the Bates
// comes from the document itself: an explicit "BATES …:"
// header line if present, otherwise the leading filename
// token (productions conventionally name each file by its
// opening Bates, e.g. "VRG-0000002_outreach.txt"). Returns
// the raw Bates string (e.g. "VRG-0000002") or null.
export function batesFromTextDocument(
  filename: string,
  text: string
): string | null {
  // Match the Bates token after a "BATES …:" label, e.g.
  // "BATES RANGE: VRG-0000002 - VRG-0000002" → "VRG-0000002".
  const header = (text || "").match(
    /BATES[^:\n]*:\s*([A-Za-z][A-Za-z0-9]*[-_ ]?\d{4,8})/i
  );
  if (header && parseBates(header[1])) {
    return header[1].trim();
  }
  // Fall back to the leading filename token.
  const base = filename.replace(/\.[^.]+$/, "");
  const lead = base.match(
    /^([A-Za-z]+[-_ ]?\d{4,8})/
  );
  if (lead && parseBates(lead[1])) {
    return lead[1];
  }
  return null;
}

// Extract Bates number from OCR text using local regex
// Returns null if no confident match
export function extractBatesFromText(
  text: string,
  profile: BatesFormatProfile | null
): {
  batesNumber: string;
  batesSeq: number;
} | null {
  if (!text || text.length < 3) return null;

  const lines = text.split("\n");
  const firstLine = lines[0] || "";
  const lastLine = lines[lines.length - 1] || "";
  // Also check second-to-last (sometimes trailing newline)
  const penultimateLine =
    lines.length > 1
      ? lines[lines.length - 2] || ""
      : "";

  // Check edges for 6-digit standalone numbers
  const candidates: Array<{
    num: string;
    seq: number;
    priority: number;
  }> = [];

  for (const [line, priority] of [
    [lastLine, 1],
    [penultimateLine, 2],
    [firstLine, 3],
  ] as const) {
    // Standalone 6-digit at end of line
    const endMatch = line.match(/\b(\d{6})\s*$/);
    if (endMatch) {
      candidates.push({
        num: endMatch[1],
        seq: parseInt(endMatch[1], 10),
        priority,
      });
    }
    // Standalone 6-digit at start of line
    const startMatch = line.match(/^\s*(\d{6})\b/);
    if (startMatch) {
      candidates.push({
        num: startMatch[1],
        seq: parseInt(startMatch[1], 10),
        priority,
      });
    }
    // CONFIDENTIAL + 6-digit
    const confMatch = line.match(
      /CONFIDENTIAL\s+(\d{6})/i
    );
    if (confMatch) {
      candidates.push({
        num: confMatch[1],
        seq: parseInt(confMatch[1], 10),
        priority,
      });
    }
  }

  if (candidates.length === 0) return null;

  // If we have a profile, prefer candidates near the
  // known range (but don't exclude — range may be wider)
  if (profile) {
    const inRange = candidates.filter(
      (c) =>
        c.seq >= profile.minSeq - 500 &&
        c.seq <= profile.maxSeq + 2000
    );
    if (inRange.length > 0) {
      inRange.sort((a, b) => a.priority - b.priority);
      return {
        batesNumber: inRange[0].num,
        batesSeq: inRange[0].seq,
      };
    }
  }

  // No profile or no in-range match — return highest
  // priority candidate
  candidates.sort((a, b) => a.priority - b.priority);
  return {
    batesNumber: candidates[0].num,
    batesSeq: candidates[0].seq,
  };
}
