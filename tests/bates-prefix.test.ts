// Tests for parseBates() and formatBates() helpers.

import { describe, it, expect } from "vitest";
import {
  parseBates,
  formatBates,
  pageRef,
  batesFromTextDocument,
} from "../src/services/bates.js";

describe("parseBates", () => {
  it("parses bare 6-digit number", () => {
    const r = parseBates("004160");
    expect(r).toEqual({
      prefix: "",
      number: "004160",
      seq: 4160,
    });
  });

  it("parses CONFIDENTIAL prefix", () => {
    const r = parseBates("CONFIDENTIAL 004160");
    expect(r).toEqual({
      prefix: "CONFIDENTIAL",
      number: "004160",
      seq: 4160,
    });
  });

  it("parses D prefix", () => {
    const r = parseBates("D 000416");
    expect(r).toEqual({
      prefix: "D",
      number: "000416",
      seq: 416,
    });
  });

  it("parses multi-word dotted prefix", () => {
    const r = parseBates("ACME MED. 000600");
    expect(r).toEqual({
      prefix: "ACME MED.",
      number: "000600",
      seq: 600,
    });
  });

  it("zero-pads 4-digit numbers", () => {
    const r = parseBates("0420");
    expect(r).toEqual({
      prefix: "",
      number: "000420",
      seq: 420,
    });
  });

  it("zero-pads 5-digit numbers", () => {
    const r = parseBates("ACME DEF 00777");
    expect(r).toEqual({
      prefix: "ACME DEF",
      number: "000777",
      seq: 777,
    });
  });

  it("returns null for null/empty input", () => {
    expect(parseBates(null)).toBeNull();
    expect(parseBates("")).toBeNull();
    expect(parseBates(undefined)).toBeNull();
  });

  it("returns null for non-numeric input", () => {
    expect(parseBates("no numbers here")).toBeNull();
  });

  it("handles trailing whitespace", () => {
    const r = parseBates("D 000416  ");
    expect(r).toEqual({
      prefix: "D",
      number: "000416",
      seq: 416,
    });
  });

  it("parses 7-digit dash prefix (VRG-0000002)", () => {
    const r = parseBates("VRG-0000002");
    expect(r).toEqual({
      prefix: "VRG-",
      number: "0000002",
      seq: 2,
    });
  });

  it("parses 7-digit dash prefix (HBG-0000153)", () => {
    const r = parseBates("HBG-0000153");
    expect(r).toEqual({
      prefix: "HBG-",
      number: "0000153",
      seq: 153,
    });
  });

  it("parses underscored prefix (DEF_XYZ_0353)", () => {
    const r = parseBates("DEF_XYZ_0353");
    expect(r).toEqual({
      prefix: "DEF_XYZ_",
      number: "000353",
      seq: 353,
    });
  });
});

describe("formatBates", () => {
  it("formats with prefix", () => {
    expect(formatBates("D", "000416")).toBe("D 000416");
  });

  it("formats CONFIDENTIAL prefix", () => {
    expect(
      formatBates("CONFIDENTIAL", "004160")
    ).toBe("CONFIDENTIAL 004160");
  });

  it("formats without prefix", () => {
    expect(formatBates(null, "000416")).toBe("000416");
    expect(formatBates("", "000416")).toBe("000416");
  });

  it("returns empty for null number", () => {
    expect(formatBates("D", null)).toBe("");
    expect(formatBates(null, null)).toBe("");
  });

  it("abuts dash/underscore prefixes to the number", () => {
    expect(formatBates("VRG-", "0000002")).toBe(
      "VRG-0000002"
    );
    expect(formatBates("DEF_XYZ_", "000353")).toBe(
      "DEF_XYZ_000353"
    );
  });

  it("round-trips parse → format", () => {
    const r = parseBates("VRG-0000002")!;
    expect(formatBates(r.prefix, r.number)).toBe(
      "VRG-0000002"
    );
  });
});

describe("batesFromTextDocument", () => {
  const headerText =
    "PRODUCTION: DEFENDANT\n" +
    "BATES RANGE: VRG-0000002 - VRG-0000002\n" +
    "DOCUMENT DATE: 2025-02-11\n" +
    "------\nbody text here";

  it("reads the opening Bates from the header", () => {
    expect(
      batesFromTextDocument(
        "VRG-0000002_pike_outreach_email.txt",
        headerText
      )
    ).toBe("VRG-0000002");
  });

  it("falls back to the leading filename token", () => {
    expect(
      batesFromTextDocument(
        "HBG-0000153_show_165.txt",
        "no header here, just body"
      )
    ).toBe("HBG-0000153");
  });

  it("returns null when no Bates is present", () => {
    expect(
      batesFromTextDocument("notes.txt", "plain body")
    ).toBeNull();
  });
});

describe("pageRef", () => {
  it("returns Bates when available", () => {
    expect(
      pageRef("D", "000416", "doc.pdf", 5)
    ).toBe("D 000416");
  });

  it("returns bare Bates without prefix", () => {
    expect(
      pageRef(null, "000416", "doc.pdf", 5)
    ).toBe("000416");
  });

  it("falls back to filename + page", () => {
    expect(
      pageRef(null, null, "Production Letter.pdf", 2)
    ).toBe("Production Letter p.2");
  });

  it("strips .pdf extension", () => {
    expect(
      pageRef(null, null, "ACME DEF 000300 - 000360.pdf", 10)
    ).toBe("ACME DEF 000300 - 000360 p.10");
  });

  it("prefers Bates over filename", () => {
    expect(
      pageRef("ACME DEF", "000300", "ACME DEF 000300 - 000360.pdf", 1)
    ).toBe("ACME DEF 000300");
  });
});
