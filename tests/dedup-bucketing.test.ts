// Regression tests for individual-dedup pre-grouping.
//
// The pre-grouping step buckets names by an extracted
// surname so Claude only sees plausibly-matching pairs.
// If surname extraction scatters variants of the same
// person across different buckets, those variants never
// reach Claude and stay as separate entities in the UI.
//
// Dedup regression case: "John Doe", "Doe, John",
// "John Doe, grievant", "Doe, J", "John Doe,
// claimant" should all bucket to "doe". The
// original naive "last whitespace token" approach put
// them in "doe", "john", "grievant", "j", "claimant" —
// none of which had ≥2 entries, so the whole person
// never got deduped.

import { describe, it, expect } from "vitest";
import {
  extractSurnameBucket,
  extractDin,
} from "../src/services/claude.js";

describe("extractSurnameBucket", () => {
  it("handles plain 'First Last'", () => {
    expect(extractSurnameBucket("John Doe")).toBe("doe");
    expect(extractSurnameBucket("Richard Roe")).toBe(
      "roe"
    );
  });

  it("handles 'Last, First' with full first name", () => {
    expect(extractSurnameBucket("Doe, John")).toBe(
      "doe"
    );
    expect(extractSurnameBucket("ROE, Richard")).toBe(
      "roe"
    );
  });

  it("handles 'Last, Initial'", () => {
    expect(extractSurnameBucket("Doe, J")).toBe("doe");
    expect(extractSurnameBucket("ROE, R")).toBe("roe");
  });

  it("strips trailing parenthesized descriptors", () => {
    expect(
      extractSurnameBucket("John Doe (plaintiff)")
    ).toBe("doe");
    expect(
      extractSurnameBucket(
        "Doe, John (DIN 99A0001)"
      )
    ).toBe("doe");
  });

  it("strips role-suffix descriptors after a comma", () => {
    expect(
      extractSurnameBucket("John Doe, grievant")
    ).toBe("doe");
    expect(
      extractSurnameBucket(
        "John Doe, claimant"
      )
    ).toBe("doe");
    expect(
      extractSurnameBucket("Jones, witness")
    ).toBe("jones");
    expect(extractSurnameBucket("Smith, defendant")).toBe(
      "smith"
    );
  });

  it("leaves credential suffixes out of the bucket key", () => {
    expect(
      extractSurnameBucket("T. Ulrich, PA-C")
    ).toBe("ulrich");
    expect(
      extractSurnameBucket(
        "Theodore Ulrich, Physician Assistant"
      )
    ).toBe("ulrich");
    expect(
      extractSurnameBucket("Jones, DIN 99A0001")
    ).toBe("jones");
  });

  it("handles titles and honorifics in 'First Last'", () => {
    expect(
      extractSurnameBucket("Dr. Irina Vasquez")
    ).toBe("vasquez");
    expect(extractSurnameBucket("CO D. Cole")).toBe("cole");
    expect(
      extractSurnameBucket("Sgt. Kowalczyk")
    ).toBe("kowalczyk");
  });

  it("case variants all bucket to 'doe'", () => {
    const variants = [
      "John Doe",
      "Doe, John",
      "John Doe, grievant",
      "Doe, J",
      "John Doe, claimant",
    ];
    const buckets = new Set(variants.map(extractSurnameBucket));
    expect(buckets.size).toBe(1);
    expect([...buckets][0]).toBe("doe");
  });
});

describe("extractDin", () => {
  it("pulls DIN from trailing credential position", () => {
    expect(extractDin("Doe, John (DIN 99A0001)")).toBe(
      "99A0001"
    );
    expect(extractDin("Jones, DIN 99A0001")).toBe(
      "99A0001"
    );
  });

  it("pulls DIN from mid-string mention", () => {
    expect(
      extractDin("John Doe DIN 99A0001 plaintiff")
    ).toBe("99A0001");
  });

  it("returns null when no DIN present", () => {
    expect(extractDin("John Doe")).toBeNull();
    expect(extractDin("Doe, John")).toBeNull();
    expect(extractDin("T. Ulrich, PA-C")).toBeNull();
  });
});
