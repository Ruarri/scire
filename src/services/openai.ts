import {
  OcrResult,
  BatesResult,
} from "../types.js";

const OPENAI_API =
  "https://api.openai.com/v1/chat/completions";
export const MODEL = "gpt-5.4-mini";
export const MODEL_BATES_RETRY = "gpt-5.4";

export class OpenAIService {
  private apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  // ── Stage 2: OCR only (no Bates) ────────────────────

  async extractText(
    pdfBase64: string,
    startPage: number,
    endPage: number,
    model: string = MODEL,
    batesFormatDescription?: string
  ): Promise<OcrResult[]> {
    const pageCount = endPage - startPage + 1;
    const pluralPage = pageCount === 1 ? "page" : "pages";

    const batesInstructions = batesFormatDescription
      ? `${batesFormatDescription}`
      : `The Bates stamp is typically a 6-digit zero-padded number in the page margin (usually bottom-right, sometimes top). Sometimes prefixed with "CONFIDENTIAL" or "D".`;

    const prompt = `You are performing OCR on a ${pageCount}-${pluralPage} PDF attached to this message. The attachment is an excerpt from a larger legal discovery document. Inside the file, the pages are numbered 1 through ${pageCount}; in the original source document these are pages ${startPage} through ${endPage}. Report results using the ORIGINAL page numbers (${startPage}..${endPage}).

For EACH page, extract:

1. **extractedText** — transcribe every word visible on the page: body text, handwritten notes, margin stamps, headers, footers, form fields, checkbox labels, timestamps, table cells. Preserve original spelling, grammar, and punctuation — do not correct them. Use [illegible] for portions you cannot read. If the page genuinely has no text at all (physically blank, unreadable scan, pure black), return an empty string.

2. **Describe non-text content inline.** If the page contains a photograph, sketch, diagram, chart, form illustration, or similar, include a brief factual description in square brackets within extractedText — e.g. "[photograph showing bruising to left eye]", "[hand-drawn diagram of cell block layout]", "[medical body chart with markings on right shoulder and left ankle]". Describe what you actually see; do not speculate.

3. **batesNumber / batesSeq** — find the Bates production stamp. ${batesInstructions} Return the digits as a zero-padded 6-character string plus the numeric value. Return null if no Bates stamp is present on the page.

4. **ocrConfidence** — 0.0 to 1.0 rating of how reliably you read this page. 1.0 = clear typed text fully readable. 0.7 = mostly readable with some handwriting or low contrast. 0.4 = heavily handwritten or faded. <0.3 = mostly unreadable.

Respond with EXACTLY ${pageCount} object${pageCount === 1 ? "" : "s"} in order, using original page numbers:

\`\`\`json
[
  {
    "pageNumber": ${startPage},
    "extractedText": "full transcription including [image descriptions in brackets] and margin stamps",
    "ocrConfidence": 0.95,
    "batesNumber": "000412",
    "batesSeq": 412
  }
]
\`\`\`

Do not refuse or say the pages are missing — the attachment contains them, just renumbered 1..${pageCount}.`;

    const resp = await fetch(OPENAI_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model,
        max_completion_tokens: 16384,
        messages: [
          {
            role: "user" as const,
            content: [
              {
                type: "file" as const,
                file: {
                  filename: "pages.pdf",
                  file_data: `data:application/pdf;base64,${pdfBase64}`,
                },
              },
              { type: "text" as const, text: prompt },
            ],
          },
        ],
      }),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `OpenAI API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      choices: Array<{
        message: { content: string };
      }>;
    };

    const content =
      data.choices[0]?.message?.content;
    if (!content)
      throw new Error("No response from OpenAI");

    const match = content.match(
      /```json\s*([\s\S]*?)```/
    );
    const jsonStr = match ? match[1] : content;

    let parsed: unknown;
    try {
      parsed = JSON.parse(jsonStr);
    } catch {
      throw new Error(
        `OCR response for pp ${startPage}-${endPage} was not parseable JSON. First 300 chars: ${content.slice(0, 300)}`
      );
    }

    if (!Array.isArray(parsed)) {
      throw new Error(
        `OCR response for pp ${startPage}-${endPage} was not an array. First 300 chars: ${content.slice(0, 300)}`
      );
    }

    return parsed.map(
      (p: Record<string, unknown>, i: number) => ({
        pageNumber:
          typeof p.pageNumber === "number"
            ? p.pageNumber
            : startPage + i,
        extractedText: String(p.extractedText || ""),
        ocrConfidence:
          typeof p.ocrConfidence === "number"
            ? p.ocrConfidence
            : 0.5,
        batesNumber: p.batesNumber
          ? String(p.batesNumber)
          : null,
        batesSeq:
          typeof p.batesSeq === "number"
            ? p.batesSeq
            : null,
      })
    );
  }

  // ── Stage 3: Bates extraction from text ────────────

  async extractBatesFromText(
    pages: Array<{
      pageNumber: number;
      text: string;
    }>,
    formatProfile: string
  ): Promise<BatesResult[]> {
    const pageList = pages
      .map((p) => {
        const t = p.text;
        // Check if a 6-digit Bates candidate is in the
        // first/last 300 chars. If yes, send just edges.
        // If no, send the full text.
        const first = t.slice(0, 300);
        const last = t.slice(-300);
        const edges = first + "\n" + last;
        const hasCandidateInEdges =
          /\b\d{6}\b/.test(edges);

        const excerpt =
          t.length <= 600 || !hasCandidateInEdges
            ? t
            : first + "\n...\n" + last;
        return `--- Page ${p.pageNumber} ---\n${excerpt}`;
      })
      .join("\n\n");

    const prompt = `You are extracting Bates production stamp numbers from legal discovery document pages.

${formatProfile ? `FORMAT PROFILE — Bates numbers in this document look like:\n${formatProfile}\n` : ""}
For each page below, identify the Bates number.

WHAT BATES NUMBERS LOOK LIKE:
- Always exactly 6 digits, zero-padded: 000412, 000533, 000620, 000777
- Sometimes with a text prefix: "CONFIDENTIAL 000533"
- Printed as a STAMP in the margin — usually bottom-right corner, sometimes top
- They appear on the FIRST or LAST line of extracted text, SEPARATED from the document content
- They are sequential: if page 1 is 000412, page 2 should be 000413

WHAT BATES NUMBERS ARE NOT:
- Short 2-3 digit numbers in the document body (those are page numbers: "252", "Page 17")
- Case numbers (23-CV-1234)
- DIN numbers (77C0003)
- Form numbers, phone numbers, dates
- Numbers embedded in document content rather than stamped in margins

CRITICAL: If you see both a 3-digit number in the content AND a 6-digit number at the very start/end of the text, the 6-DIGIT number is the Bates stamp. Always prefer the 6-digit zero-padded number.

Respond with a JSON array:
\`\`\`json
[
  { "pageNumber": 1, "batesNumber": "000412", "batesPrefix": "", "batesSeq": 412 },
  { "pageNumber": 2, "batesNumber": "CONFIDENTIAL 000533", "batesPrefix": "CONFIDENTIAL", "batesSeq": 533 },
  { "pageNumber": 3, "batesNumber": null, "batesPrefix": null, "batesSeq": null }
]
\`\`\`

Pages to analyze:
${pageList}`;

    const resp = await fetch(OPENAI_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model: MODEL,
        max_completion_tokens: 4096,
        messages: [
          {
            role: "user" as const,
            content: prompt,
          },
        ],
      }),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `OpenAI API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      choices: Array<{
        message: { content: string };
      }>;
    };

    const content =
      data.choices[0]?.message?.content;
    if (!content) return [];

    const match = content.match(
      /```json\s*([\s\S]*?)```/
    );
    const jsonStr = match ? match[1] : content;

    try {
      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed)) {
        return parsed.map(
          (p: Record<string, unknown>) => ({
            pageNumber:
              typeof p.pageNumber === "number"
                ? p.pageNumber
                : 0,
            batesNumber: p.batesNumber
              ? String(p.batesNumber)
              : null,
            batesPrefix: p.batesPrefix
              ? String(p.batesPrefix)
              : null,
            batesSeq:
              typeof p.batesSeq === "number"
                ? p.batesSeq
                : null,
          })
        );
      }
    } catch {
      console.error(
        "Failed to parse Bates result:",
        content.slice(0, 200)
      );
    }

    return [];
  }

  // ── Stage 4: Bates retry (GPT-5.4 with PDF image) ─

  async retryBatesExtraction(
    pdfBase64: string,
    pageNumber: number,
    surroundingBates: {
      before: Array<{ page: number; bates: string }>;
      after: Array<{ page: number; bates: string }>;
    }
  ): Promise<{
    batesNumber: string | null;
    batesPrefix: string | null;
    batesSeq: number | null;
  }> {
    let context = "";
    if (surroundingBates.before.length > 0) {
      context +=
        "Bates numbers on PRECEDING pages:\n";
      for (const b of surroundingBates.before) {
        context += `  Page ${b.page}: ${b.bates}\n`;
      }
    }
    if (surroundingBates.after.length > 0) {
      context +=
        "Bates numbers on FOLLOWING pages:\n";
      for (const b of surroundingBates.after) {
        context += `  Page ${b.page}: ${b.bates}\n`;
      }
    }

    const prompt = `You are re-examining page ${pageNumber} of a legal discovery document produced in litigation. A previous OCR pass FAILED to find the Bates number on this page. Your job is to find it.

CRITICAL CONTEXT: This is a discovery production. Every page in this document has been Bates-stamped. The Bates number IS on this page — you need to find it. It is typically a 6-digit zero-padded number (e.g. 003207, 000956, 004160), sometimes preceded by a prefix like "CONFIDENTIAL" or "D".

${context ? `Bates numbers from the pages IMMEDIATELY ADJACENT to this one (within 5 page numbers), provided for FORMAT and POSITION reference only — NOT to guess this page's number:\n${context}\nUse them to know what a Bates stamp looks like in this production and roughly where it sits on the page. Do NOT pick a number that "fits the sequence" — report the digits you actually see stamped on THIS page, even if those digits break the apparent sequence. If you see 000744 on the page, report 000744 even if the neighbors suggest 000787. Reading the stamp takes precedence over inferring from context.\n\n` : ""}WHERE TO LOOK — Bates stamps are often:
- Very small text (6-8pt font), easy to miss
- Printed in black, grey, or faded ink at the very edge of the page
- In the bottom-right corner, bottom-center, or bottom-left margin
- Sometimes in the top margin
- May be partially cut off by scanning
- May be rotated or at an angle
- May overlap with other content
- On a dark or noisy background (scanned documents)
- Sometimes stamped over existing text or in the gutter

WHAT TO LOOK FOR — The Bates number on this page is almost certainly:
- A 6-digit number, zero-padded (e.g. 003804, 001248)
- Possibly with a text prefix before it (e.g. "CONFIDENTIAL 004160", "D 000931")
- In a consistent position with surrounding pages
- NOT a page number, exhibit number, or case number — it is a production stamp added for litigation

Look at every pixel of every margin. Zoom into corners. Check for faint or partially obscured text. If the page appears blank or has very little content, the Bates stamp may be the ONLY text on the page.

Respond with JSON:
\`\`\`json
{ "batesNumber": "003804", "batesPrefix": "", "batesSeq": 3804 }
\`\`\`

Only respond with null values if you have examined every margin carefully and are certain there is no stamped number:
\`\`\`json
{ "batesNumber": null, "batesPrefix": null, "batesSeq": null }
\`\`\``;

    const body = {
      model: MODEL_BATES_RETRY,
      max_completion_tokens: 1024,
      messages: [
        {
          role: "user" as const,
          content: [
            {
              type: "file" as const,
              file: {
                filename: "page.pdf",
                file_data: `data:application/pdf;base64,${pdfBase64}`,
              },
            },
            {
              type: "text" as const,
              text: prompt,
            },
          ],
        },
      ],
    };

    const resp = await fetch(OPENAI_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `OpenAI API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      choices: Array<{
        message: { content: string };
      }>;
    };

    const content =
      data.choices[0]?.message?.content;
    if (!content) {
      return {
        batesNumber: null,
        batesPrefix: null,
        batesSeq: null,
      };
    }

    const match = content.match(
      /```json\s*([\s\S]*?)```/
    );
    const jsonStr = match ? match[1] : content;

    try {
      const parsed = JSON.parse(jsonStr) as Record<
        string,
        unknown
      >;
      return {
        batesNumber: parsed.batesNumber
          ? String(parsed.batesNumber)
          : null,
        batesPrefix: parsed.batesPrefix
          ? String(parsed.batesPrefix)
          : null,
        batesSeq:
          typeof parsed.batesSeq === "number"
            ? parsed.batesSeq
            : null,
      };
    } catch {
      return {
        batesNumber: null,
        batesPrefix: null,
        batesSeq: null,
      };
    }
  }
}
