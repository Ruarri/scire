import { describe, it, expect } from "vitest";
import {
  detectBatesFormat,
  extractBatesFromText,
} from "../src/services/bates.js";

// All filenames and page text below are synthetic.

describe("detectBatesFormat", () => {
  it("detects range from dash-separated filenames", () => {
    const profile = detectBatesFormat([
      "1100 - 1108 SHIFT LOG.pdf",
      "0900 - ACME 000950 INTAKE.pdf",
      "0300 - ACME 000305 INSPECTION.pdf",
    ]);
    expect(profile).not.toBeNull();
    expect(profile!.minSeq).toBe(305);
    expect(profile!.maxSeq).toBe(1108);
    expect(profile!.digitCount).toBe(6);
  });

  it("detects range from bracket notation", () => {
    const profile = detectBatesFormat([
      "0700 ABC-22-0001 [0700-0742].pdf",
      "0805 [0805].pdf",
    ]);
    expect(profile).not.toBeNull();
    expect(profile!.minSeq).toBe(700);
    expect(profile!.maxSeq).toBe(805);
  });

  it("detects 6-digit inline numbers", () => {
    const profile = detectBatesFormat([
      "ACME 001000 INTAKE.pdf",
      "ACME DEFS 003500 POLICY MANUAL.pdf",
    ]);
    expect(profile).not.toBeNull();
    expect(profile!.minSeq).toBe(1000);
    expect(profile!.maxSeq).toBe(3500);
  });

  it("returns null for no Bates filenames", () => {
    const profile = detectBatesFormat([
      "random document.pdf",
      "another file.pdf",
    ]);
    expect(profile).toBeNull();
  });

  it("generates a description for OCR prompt", () => {
    const profile = detectBatesFormat([
      "1100 - 1108 SHIFT LOG.pdf",
    ]);
    expect(profile!.description).toContain(
      "6-digit"
    );
    expect(profile!.description).toContain(
      "001100"
    );
  });
});

describe("extractBatesFromText", () => {
  const profile = detectBatesFormat([
    "0410 - ACME 000420 NOTICE.pdf",
    "0700 ABC [0700-0742].pdf",
  ]);

  it("finds 6-digit at last line", () => {
    const result = extractBatesFromText(
      "Some content\nMore content\n000412",
      profile
    );
    expect(result).not.toBeNull();
    expect(result!.batesNumber).toBe("000412");
    expect(result!.batesSeq).toBe(412);
  });

  it("finds 6-digit at first line", () => {
    const result = extractBatesFromText(
      "000118\nACME RECORDS DIVISION\nContent",
      profile
    );
    expect(result).not.toBeNull();
    expect(result!.batesNumber).toBe("000118");
  });

  it("finds CONFIDENTIAL prefix at last line", () => {
    const result = extractBatesFromText(
      "Content here\nCONFIDENTIAL 000533",
      profile
    );
    expect(result).not.toBeNull();
    expect(result!.batesNumber).toBe("000533");
    expect(result!.batesSeq).toBe(533);
  });

  it("finds CONFIDENTIAL at end with trailing whitespace", () => {
    const result = extractBatesFromText(
      "Content\nCONFIDENTIAL 000534\n",
      profile
    );
    expect(result).not.toBeNull();
    expect(result!.batesNumber).toBe("000534");
  });

  it("prefers last line over first line", () => {
    const result = extractBatesFromText(
      "000001\nContent\n000412",
      profile
    );
    expect(result).not.toBeNull();
    expect(result!.batesNumber).toBe("000412");
  });

  it("does NOT match short numbers", () => {
    const result = extractBatesFromText(
      "PAGE 252\nSome content\nPage 253",
      profile
    );
    expect(result).toBeNull();
  });

  it("does NOT match form codes", () => {
    const result = extractBatesFromText(
      "FRM012 HEARING DISPOSITION\nContent",
      profile
    );
    expect(result).toBeNull();
  });

  it("returns null for empty text", () => {
    expect(
      extractBatesFromText("", profile)
    ).toBeNull();
    expect(
      extractBatesFromText("ab", profile)
    ).toBeNull();
  });

  it("finds number in penultimate line when last is empty", () => {
    const result = extractBatesFromText(
      "Content\n000412\n",
      profile
    );
    expect(result).not.toBeNull();
    expect(result!.batesNumber).toBe("000412");
  });

  it("prefers in-range candidates when profile exists", () => {
    // 999999 is out of range, 001234 is in range
    const result = extractBatesFromText(
      "999999\nContent\n001234",
      profile
    );
    expect(result).not.toBeNull();
    expect(result!.batesNumber).toBe("001234");
  });
});
