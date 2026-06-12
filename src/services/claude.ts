import { Env, TimelineEvent } from "../types.js";

const ANTHROPIC_API = "https://api.anthropic.com/v1/messages";
const MODEL = "claude-sonnet-4-6";

// ── Individual dedup helpers ─────────────────────────
//
// Names coming out of timeline extraction are messy. Same
// person surfaces as "John Doe", "Doe, John",
// "John Doe, plaintiff", "Doe, J", "John Doe,
// witness", etc. Before we ever hand batches
// to Claude, we bucket by surname so the model only sees
// plausibly-related pairs. These helpers make the
// bucketing robust to "Last, First" form and role-suffix
// noise that the original naive last-whitespace-token
// approach would otherwise scatter across unrelated
// buckets.

// Role / descriptor words that frequently follow a comma
// in case-document references. Matching any of these as
// the tail chunk after a comma means "strip this suffix".
// Case-insensitive. NOT a complete list — erring toward
// recall: a false-strip just means we keep looking; a
// missed strip means variants get scattered.
const ROLE_SUFFIX_RE =
  /,\s*(grievant|plaintiff|claimant|defendant|witness|staff|officer|nurse|doctor|administrator|petitioner|respondent|counsel|attorney|deceased|decedent|complainant|victim|subject)\b[^,]*/gi;

// Medical / legal credentials + DIN numbers. We already
// know these shouldn't become the bucket key.
const CREDENTIAL_SUFFIX_RE =
  /,\s*(RN|MD|DO|PA-C|PA|NP|LPN|DIN\s+\S+|Esq\.?|PhD|JD)\s*$/gi;

// Grab a DIN from anywhere in the name. DIN format is a
// year + letter + number (e.g. "99A0001") but OCR can
// break that — be lenient.
const DIN_RE = /\bDIN\s+([A-Z0-9]{5,10})/i;

export function extractSurnameBucket(name: string): string {
  // 1. Strip trailing parenthesized descriptor:
  //    "John Doe (plaintiff)" → "John Doe"
  let s = name.replace(/\s*\([^)]*\)\s*$/, "").trim();

  // 2. Strip trailing role/credential suffixes. Repeat to
  //    handle stacked suffixes like ", plaintiff, RN".
  for (let i = 0; i < 3; i++) {
    const next = s
      .replace(ROLE_SUFFIX_RE, "")
      .replace(CREDENTIAL_SUFFIX_RE, "")
      .trim();
    if (next === s) break;
    s = next;
  }

  // 3. If a comma remains, it's almost always "Last, First"
  //    ("Doe, John"). Use the part before the first
  //    comma as the surname — but only when the before-
  //    comma chunk is short (≤2 tokens), otherwise it's
  //    more likely a "First M. Last, unrecognized-role".
  const commaIdx = s.indexOf(",");
  if (commaIdx > 0) {
    const before = s.substring(0, commaIdx).trim();
    const beforeTokens = before.split(/\s+/);
    if (beforeTokens.length <= 2 && before.length >= 2) {
      return beforeTokens[
        beforeTokens.length - 1
      ].toLowerCase();
    }
  }

  // 4. "First Last" — take the last whitespace token.
  const tokens = s.split(/\s+/).filter(Boolean);
  return (tokens[tokens.length - 1] || s).toLowerCase();
}

export function extractDin(name: string): string | null {
  const m = name.match(DIN_RE);
  return m ? m[1].toUpperCase() : null;
}

export class ClaudeService {
  private apiKey: string;

  constructor(env: Env) {
    this.apiKey = env.ANTHROPIC_API_KEY;
  }

  async buildTimelineFromPages(
    pageText: string,
    documentFilename: string,
    caseContext: string
  ): Promise<
    Array<{
      date: string | null;
      time: string | null;
      location: string | null;
      event: string;
      notes: string | null;
      individuals: string | null;
      documentType: string | null;
      batesReferences: string | null;
    }>
  > {
    const prompt = `You are building a CRISP NARRATIVE TIMELINE of the core events under investigation in a litigation matter. This is NOT a complete record of every document — it is the factual story of the dispute, as an attorney handing off the file would want to see it.

Document: ${documentFilename}

# CASE CONTEXT — the dispute you're timelining

${caseContext}

# WHAT BELONGS ON THIS TIMELINE

Only events that a lawyer would cite as part of the case's narrative:

- **The incident(s)** — the events the claims arise from: the alleged act, transaction, breach, injury, or violation at the heart of the dispute
- **Complaints & their resolution** — formal complaints, grievances, or claims: filed, investigated, decided, appealed (one row PER complaint's lifecycle, not per routing step)
- **Correspondence & filings** — letters about the dispute, internal reports/investigations, sworn statements, court filings, orders
- **Acute / incident-triggered events** — consequences tied to the incident: injuries, medical encounters, emergency actions, new findings or diagnoses, refusals or denials tied to the dispute
- **Changes** — a material change in status, condition, role, assignment, or treatment (not routine continuation); transfers; disciplinary actions; significant updates
- **Procedural milestones** — date complaint filed, service, key hearings, depositions, expert designations

# WHAT TO EXCLUDE — even though it mentions a party

This is the real discipline. When in doubt, EXCLUDE.

- **Routine/unchanged activity.** Standard periodic entries, routine forms, "no change" notes, ongoing activity that records no new development. If nothing CHANGED, it's not a timeline event.
- **Multiple entries on the same day about the same topic.** Several routine same-day entries with no change collapse to ONE row (or zero if nothing changed), not many.
- **Lifecycle-step duplicates.** A single event that appears across multiple documents (e.g. a complaint in the complaint file, the hearing packet, and the correspondence file) is ONE event. Combine their Bates refs with semicolons.
- **Background.** Training/certification records, policy revision dates, form metadata, historic citations, personnel/employment history, confidentiality headers, routing slips, table-of-contents pages, Bates-stamp-only pages.
- **Log entries not tied to the dispute.** A routine log entry that doesn't name a party AND isn't on a relevant date = skip.
- **Boilerplate.** Generic counts, rosters, inventory or audit logs unrelated to the parties.

# HOW TO WRITE AN EVENT THAT BELONGS

| Column | Description |
|--------|-------------|
| date | Event date in ISO format (YYYY-MM-DD). Every entry MUST have a date. If undated, approximate from context and add "[approx.]" in notes. |
| time | Time as written ("3:13pm", "11pm–7am shift"). Blank if not stated. |
| event | SHORT label — location + action. Examples: "Site A – incident", "Complaint G-0123-20 filed", "ER visit – injury treated", "Status / assignment change", "Transfer to Site B", "Demand letter sent". |
| notes | 2-4 KEY sentences: who did what, injuries/findings, outcome. If one direct quote exemplifies the event, include it verbatim (preserve typos/shorthand) — trim with "..." if too long. Do NOT transcribe entire documents or give blow-by-blow accounts. The full text is stored elsewhere; notes are a summary for scanning. |
| individuals | Named people with role (e.g. "Dr. Irina Vasquez", "Maria Delgado, RN"). "?" if illegible. |
| documentType | ONLY use: Medical Record, Log Book, Complaint, Investigation Report, Correspondence, Email, Memo, Disciplinary Record, Incident Report, Photograph, Video, Audio |
| batesReferences | The Bates production stamp from the source page(s). Include any prefix that appears on the stamp (e.g. "ACME MED. 000600", "D 000974") — the prefix identifies which production the page comes from. Combine multi-page with semicolons: "D 000974; D 001029". Use dash for ranges: "D 000642 – 000643". |

# ROLE RULES — one row per DISPUTE EVENT, not per filing or routing step

1. **Collapse routine days.** Multiple same-day entries about the same topic with no change → one row (or zero if nothing happened). Use the substantive one as the notes anchor.
2. **Collapse complaint lifecycles.** One row per complaint, not per routing/response. Quote the operative complaint. Combine Bates with semicolons.
3. **Skip unchanged status.** If you're about to write "no change, continues as before" — don't. That's not a timeline event.
4. **Near-verbatim for the events you DO include.** Direct quotes, preserve typos and shorthand. No paraphrasing.
5. Every row MUST have a date and a Bates reference.
6. **If the pages contain NO narrative events**, return an empty array \`[]\`. Expect this for personnel files, training binders, routine log stretches, policy manuals.

A good test: **would an attorney cite this entry in the statement of facts or a motion timeline?** If not, skip it.

Respond with a JSON array:
\`\`\`json
[
  {
    "date": "2021-03-09",
    "time": "1:00pm",
    "event": "EB – mental-health crisis / PSU referral",
    "notes": "Per housing officer, resident stated he \\"cant do this no more\\" and refused to lock in. Referred to PSU on an emergency basis and placed on watch pending eval. RN noted no acute distress, VS stable.",
    "individuals": "Jane Roe, RN; Sgt Smith",
    "documentType": "Medical Record",
    "batesReferences": "D 416"
  }
]
\`\`\`

Source pages:
${pageText}`;

    const body = {
      model: MODEL,
      max_tokens: 32768,
      messages: [
        { role: "user" as const, content: prompt },
      ],
    };

    const resp = await fetch(ANTHROPIC_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `Anthropic API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      content: Array<{ type: string; text: string }>;
    };

    const content = data.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");

    const match = content.match(
      /```json\s*([\s\S]*?)```/
    );
    const jsonStr = match ? match[1] : content;

    try {
      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed)) {
        return parsed.map(
          (e: Record<string, unknown>) => ({
            date: e.date ? String(e.date) : null,
            time: e.time ? String(e.time) : null,
            location: e.location
              ? String(e.location)
              : null,
            event: String(e.event || ""),
            notes: e.notes ? String(e.notes) : null,
            individuals: e.individuals
              ? String(e.individuals)
              : null,
            documentType: e.documentType
              ? String(e.documentType)
              : null,
            batesReferences: e.batesReferences
              ? String(e.batesReferences)
              : null,
          })
        );
      }
    } catch {
      console.error(
        "Failed to parse timeline from pages:",
        content.slice(0, 200)
      );
    }

    return [];
  }

  async generateSummary(
    documentText: string,
    documentFilename: string
  ): Promise<string> {
    const prompt = `You are a legal research assistant. Write a concise summary (2-4 sentences) of this discovery document from a litigation matter.

Document filename: ${documentFilename}

Focus on:
- What type of document this is (report, correspondence, medical record, transcript, etc.)
- The key people, events, or decisions described
- The date range covered, if apparent
- Why this document matters to the case

Keep it factual and concise. Do not speculate. Format your response in Markdown (use **bold** for names and dates, bullet points for key facts if helpful). Return ONLY the summary, no headings or labels.

Document text:
${documentText.slice(0, 30000)}`;

    const body = {
      model: MODEL,
      max_tokens: 512,
      messages: [
        { role: "user" as const, content: prompt },
      ],
    };

    const resp = await fetch(ANTHROPIC_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `Anthropic API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      content: Array<{ type: string; text: string }>;
    };

    return (
      data.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("")
        .trim() || ""
    );
  }

  async classifyDocument(
    filename: string,
    summary: string | null,
    firstPageText: string
  ): Promise<string | null> {
    const prompt = `You are classifying a document from a legal discovery production. Return ONE short label (1–4 words) describing the document's primary type — something a lawyer would pick from a controlled vocabulary.

Preferred labels (use these when they fit):
Medical Record, Incident Report, Complaint, Investigation Report, Disciplinary Record, Log Book, Correspondence, Email, Memo, Deposition, Transcript, Court Filing, Contract, Financial Record, Policy/Directive, Training Material, Personnel File, Photograph, Video, Audio, Case Summary, Bates Index, Production Letter

Important: a letter from counsel that lists Bates ranges assigned to a production is a "Production Letter" (correspondence), NOT a "Bates Index." A Bates Index is a lookup table embedded within the production itself.

If none fit, coin a concise label in the same style. Do NOT explain. Do NOT return punctuation around the label. Return ONLY the label text.

Filename: ${filename}
${summary ? `Existing summary:\n${summary}\n\n` : ""}First-page text (truncated):
${firstPageText.slice(0, 4000)}`;

    const body = {
      model: MODEL,
      max_tokens: 32,
      messages: [
        { role: "user" as const, content: prompt },
      ],
    };

    const resp = await fetch(ANTHROPIC_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `Anthropic API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      content: Array<{ type: string; text: string }>;
    };

    const label = data.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("")
      .trim()
      .replace(/^[\s"'`]+|[\s"'`.]+$/g, "");

    return label || null;
  }

  async generateCaseOverview(
    caseName: string,
    caseDescription: string | null,
    docs: Array<{
      filename: string;
      documentType: string | null;
      summary: string | null;
      pageCount: number | null;
      batesRange: string | null;
    }>
  ): Promise<string> {
    const docList = docs
      .map((d, i) => {
        const meta = [
          d.documentType ? `type: ${d.documentType}` : null,
          d.pageCount ? `${d.pageCount}pp` : null,
          d.batesRange ? `Bates ${d.batesRange}` : null,
        ]
          .filter(Boolean)
          .join(" · ");
        return `### Document ${i + 1}: ${d.filename}
${meta ? meta + "\n" : ""}${d.summary || "(no summary available)"}`;
      })
      .join("\n\n");

    const prompt = `You are a paralegal preparing a handover Case Summary for an attorney. Write the summary in Markdown, following the exact 10-section structure below. Base your summary STRICTLY on the document summaries provided — do not invent parties, claims, dates, or procedural history. If a section has no supporting material in the documents, write "Not evidenced in the documents reviewed." rather than speculating.

Use **bold** for names, dates, and Bates references. Use bullet points where a section calls for a list. Keep the overall summary focused and factual; this is a handover document, not an argumentative brief.

## Required structure (use these exact headings):

**CASE SUMMARY**
*Matter: ${caseName} | Prepared: ${new Date().toISOString().slice(0, 10)}*

---

**1. Case Overview**
One paragraph — nature of the dispute, jurisdiction/court if known, current stage.

**2. Parties**
- *Plaintiff(s):* name, role, brief background
- *Defendant(s):* name, role, brief background
- *Third parties / intervenors* if any

**3. Background Facts**
Chronological narrative, 1–3 paragraphs. What happened, when, who was involved.

**4. Claims & Causes of Action**
Each claim listed with legal basis (e.g. negligence, breach of contract, statutory violation, civil-rights claim) and remedy sought.

**5. Defences**
Key defences raised, including any counterclaims.

**6. Key Arguments**
Plaintiff's theory vs defendant's theory — the core legal and factual disputes.

**7. Key Evidentiary Filings**
Indexed list of material documents with Bates references. Reference the filenames provided.

**8. Procedural History**
Hearings held, orders made, deadlines passed.

**9. Upcoming Deadlines & Open Issues**
What needs doing, by when, unresolved strategic questions.

**10. Risks & Assessment**
Honest view of case strengths/weaknesses and likely outcome.

---

## Inputs

${caseDescription ? `**Case description (from user):** ${caseDescription}\n\n` : ""}**Documents in this case (${docs.length}):**

${docList}

---

Return ONLY the case summary in Markdown. Do not wrap it in a code block. Do not add a preamble.`;

    const body = {
      model: MODEL,
      max_tokens: 8192,
      messages: [
        { role: "user" as const, content: prompt },
      ],
    };

    const resp = await fetch(ANTHROPIC_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `Anthropic API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      content: Array<{ type: string; text: string }>;
    };

    return data.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("")
      .trim();
  }

  async deduplicateIndividuals(
    names: string[]
  ): Promise<
    Array<{ canonical: string; aliases: string[] }>
  > {
    // Pre-group by last name so we only send ambiguous
    // names (2+ entries sharing a last name) to Claude.
    // With 1,800+ names, sending everything in one call
    // makes the model narrate instead of outputting JSON.
    const lastNameGroups = new Map<
      string,
      string[]
    >();
    for (const name of names) {
      const last = extractSurnameBucket(name);
      if (!lastNameGroups.has(last)) {
        lastNameGroups.set(last, []);
      }
      lastNameGroups.get(last)!.push(name);
    }

    // Second pass: names that share a DIN must land in
    // the same bucket even if their surface forms bucket
    // differently (e.g. OCR misread one variant so the
    // "surname" extracted differs). DIN is a globally
    // unique identifier in the source records — if two
    // entries share it, they're the same person.
    const dinGroups = new Map<string, string[]>();
    for (const name of names) {
      const din = extractDin(name);
      if (!din) continue;
      if (!dinGroups.has(din)) dinGroups.set(din, []);
      dinGroups.get(din)!.push(name);
    }
    for (const [, group] of dinGroups) {
      if (group.length < 2) continue;
      // Merge this DIN group into a single bucket keyed
      // by the first name's surname (so it joins any
      // existing surname bucket rather than competing).
      const bucketKey = extractSurnameBucket(group[0]);
      const bucket = lastNameGroups.get(bucketKey) ?? [];
      for (const n of group) {
        if (!bucket.includes(n)) bucket.push(n);
        // Remove from any other bucket it may be in
        for (const [k, b] of lastNameGroups) {
          if (k === bucketKey) continue;
          const i = b.indexOf(n);
          if (i >= 0) b.splice(i, 1);
        }
      }
      lastNameGroups.set(bucketKey, bucket);
    }

    const ambiguous: string[] = [];
    for (const group of lastNameGroups.values()) {
      if (group.length >= 2) {
        ambiguous.push(...group);
      }
    }

    if (ambiguous.length === 0) return [];

    // Chunk into batches of ~300
    const BATCH = 300;
    const allGroups: Array<{
      canonical: string;
      aliases: string[];
    }> = [];

    for (
      let i = 0;
      i < ambiguous.length;
      i += BATCH
    ) {
      const batch = ambiguous.slice(i, i + BATCH);
      const groups = await this.dedupBatch(batch);
      allGroups.push(...groups);
    }

    return allGroups;
  }

  private async dedupBatch(
    names: string[]
  ): Promise<
    Array<{ canonical: string; aliases: string[] }>
  > {
    const prompt = `You are deduplicating a list of named individuals extracted from legal case documents. Many entries refer to the same person under different name forms.

STEP 1 — EXTRACT CORE NAME AND ROLE:
For each entry, identify two things:
  a) CORE NAME: the person's first name (or initial) and last name, ignoring punctuation differences. Normalize "ROE, R" → "R. Roe", etc.
  b) ROLE: any title, rank, credential, or descriptor (e.g., Superintendent, C.O., Nurse, PA-C, Inmate, DIN number). A single entry may have zero or multiple role markers.

STEP 2 — MATCH ON CORE NAME:
Two entries refer to the same person if their core names share the same last name AND a compatible first name or initial:
- Same initial: "A. Vega" + "A. Vega" → MATCH
- Initial matches full name: "R. Roe" + "Richard Roe" → MATCH
- Different first names/initials → NEVER match: "D. Cole" + "B. Cole" → different people
- Last name only (no first name or initial on one side): match only if the surname is uncommon

STEP 3 — USE ROLE AS SUPPORTING EVIDENCE:
Titles and roles help confirm or reject a match — they are not just noise.
- Consistent or related roles SUPPORT a match: "Superintendent A. Vega" + "Acting Supt. A. Vega" + "FDS A. Vega" → all supervisory/admin roles, clearly the same person.
- Variations within the same career track are normal — people get promoted, serve in acting capacity, or are referenced by different levels of formality. These should still match: "Sgt. Kowalczyk" + "Officer Kowalczyk" + "C.O. Kowalczyk" → same person (the same role family).
- PROCEDURAL role descriptors like "plaintiff", "claimant", "complainant", "witness", "petitioner", "respondent", "defendant" describe someone's posture in a proceeding — they are NOT differentiating. The same person naturally picks up multiple such labels (a person is the plaintiff in a lawsuit AND a claimant AND a complainant on a form — all the same human). Match on the core name; ignore these suffixes.
- Conflicting roles that indicate fundamentally different people REJECT a match: "Witness R. Jones" vs "Officer R. Jones" → different people. "Nurse B. Smith" vs "Patient B. Smith" → different people.
- Medical credential variations are the same person: "T. Ulrich, PA-C" + "Theodore Ulrich, Physician Assistant" → same.

DIN OVERRIDE: when two entries both carry a DIN number (a state-issued identification number, e.g. "99A0001"), they are the same person IF the DINs match exactly, regardless of any other variation in name or role. DIN is a globally unique state identifier. A shared DIN is the strongest possible match signal.

Same last name alone is NOT enough for common surnames — there could be two people named Johnson.
When genuinely uncertain, keep separate. False negatives (two entries for one person) are safer than false positives (merging different people).

CANONICAL NAME: pick the most complete form (full first name over initial). Include one clean title if present (e.g., "Superintendent" not "A/Superintendent" or "Acting Supt.").

Return a JSON array. Only include groups with 2+ entries. Omit individuals with no aliases.

\`\`\`json
[
  {"canonical": "Superintendent A. Vega", "aliases": ["A. Vega", "A/Superintendent A. Vega", "Acting Supt. A. Vega", "FDS A. Vega", "A. Vega, Superintendent", "A. Vega, Acting Superintendent"]},
  {"canonical": "C.O. David Cole", "aliases": ["C.O. D. Cole", "C.O. Cole"]},
  {"canonical": "Richard Roe, DIN 88B0002", "aliases": ["ROE, R", "R. Roe", "Richard Roe"]}
]
\`\`\`

Names to analyze (${names.length} total):
${names.join("\n")}`;

    const body = {
      model: MODEL,
      max_tokens: 8192,
      messages: [
        { role: "user" as const, content: prompt },
      ],
    };

    const resp = await fetch(ANTHROPIC_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `Anthropic API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      content: Array<{ type: string; text: string }>;
    };

    const content = data.content
      .filter((c) => c.type === "text")
      .map((c) => c.text)
      .join("");

    const match = content.match(
      /```json\s*([\s\S]*?)```/
    );
    const jsonStr = match ? match[1] : content;

    try {
      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed)) {
        return parsed.map(
          (g: Record<string, unknown>) => ({
            canonical: String(g.canonical || ""),
            aliases: Array.isArray(g.aliases)
              ? g.aliases.map(String)
              : [],
          })
        );
      }
    } catch {
      console.error(
        "Failed to parse dedup result:",
        content.slice(0, 300)
      );
    }
    return [];
  }

  async extractTimeline(
    documentText: string,
    documentFilename: string,
    batesMapping: Array<{
      pageNumber: number;
      batesNumber: string | null;
      ref: string;
    }>,
    existingDocType?: string
  ): Promise<TimelineEvent[]> {
    const batesMap = batesMapping
      .map(
        (b) => `Page ${b.pageNumber}: ${b.ref}`
      )
      .join("\n");

    const prompt = `You are a legal research assistant analyzing a document from a litigation matter. Your task is to extract a chronological timeline of events from this document.

Document filename: ${documentFilename}
${existingDocType ? `Document type: ${existingDocType}` : ""}

Page reference mapping (page -> reference):
${batesMap}

Document text:
---
${documentText}
---

Extract EVERY distinct event, medical encounter, incident, or action documented in this text. For each event, provide:

1. **date** — ISO format YYYY-MM-DD if possible, or partial date
2. **time** — as written in the document (e.g., "3:13pm", "1500", "morning")
3. **location** — where the event occurred (e.g., facility name, unit, room)
4. **description** — brief factual description of what happened
5. **notes** — direct quotes or important details from the document (preserve original language including errors)
6. **individuals** — names and roles of people mentioned (semicolon-separated)
7. **documentType** — use ONLY one of: Medical Record, Log Book, Complaint, Investigation Report, Correspondence, Email, Memo, Disciplinary Record, Incident Report, Photograph, Video, Audio
8. **batesReferences** — the page reference(s) from the mapping above. For Bates-stamped pages use the Bates number with any prefix (e.g., "D 659 - 660" for ranges, "D 532; D 387" for non-consecutive). For non-Bates pages use the filename reference exactly as shown in the mapping (e.g., "Production Letter p.2").
9. **sourcePageNumbers** — array of page numbers in the document

Respond with a JSON array:
\`\`\`json
[
  {
    "date": "2021-03-09",
    "time": "3:00pm",
    "location": "Riverside CF ER",
    "description": "Arrives at Riverside CF ER",
    "notes": "Direct quote from document...",
    "individuals": "ED - PA John Q. Smith",
    "documentType": "Medical Record",
    "batesReferences": "D 649; D 656",
    "sourcePageNumbers": [5, 12]
  }
]
\`\`\`

Important:
- Extract events in chronological order
- Every event MUST have at least one Bates reference
- Preserve original language in quotes, including misspellings
- If a single page contains multiple events (different dates/times), create separate entries
- Be thorough — extract every factual event, no matter how small`;

    const response = await this.callClaude(prompt);
    return this.parseTimelineEvents(response);
  }

  private async callClaude(
    prompt: string,
    pdfBase64?: string
  ): Promise<string> {
    const content: Array<Record<string, unknown>> =
      [];

    if (pdfBase64) {
      content.push({
        type: "document",
        source: {
          type: "base64",
          media_type: "application/pdf",
          data: pdfBase64,
        },
      });
    }

    content.push({ type: "text", text: prompt });

    const body = {
      model: MODEL,
      max_tokens: 16384,
      messages: [{ role: "user", content }],
    };

    const resp = await fetch(ANTHROPIC_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `Claude API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      content: Array<{ type: string; text: string }>;
    };
    const textBlock = data.content.find(
      (b) => b.type === "text"
    );
    if (!textBlock) {
      throw new Error("No text response from Claude");
    }
    return textBlock.text;
  }

  private parseTimelineEvents(
    response: string
  ): TimelineEvent[] {
    const match = response.match(
      /```json\s*([\s\S]*?)```/
    );
    const jsonStr = match ? match[1] : response;

    try {
      const parsed = JSON.parse(jsonStr);
      if (Array.isArray(parsed)) {
        return parsed.map(
          (e: Record<string, unknown>) => ({
            date: e.date ? String(e.date) : null,
            time: e.time ? String(e.time) : null,
            location: e.location
              ? String(e.location)
              : null,
            description: String(
              e.description || ""
            ),
            notes: e.notes ? String(e.notes) : null,
            individuals: e.individuals
              ? String(e.individuals)
              : null,
            documentType: e.documentType
              ? String(e.documentType)
              : null,
            batesReferences: e.batesReferences
              ? String(e.batesReferences)
              : null,
            sourcePageNumbers: Array.isArray(
              e.sourcePageNumbers
            )
              ? (e.sourcePageNumbers as number[])
              : [],
          })
        );
      }
    } catch {
      console.error(
        "Failed to parse timeline events:",
        response.slice(0, 200)
      );
    }

    return [];
  }

  // Merge duplicate timeline events that describe
  // the same incident from different source documents.
  // Input: array of events for a single date.
  // Output: groups of event IDs that should be merged.
  async mergeTimelineEvents(
    events: Array<{
      id: string;
      time: string | null;
      summary: string;
      notes: string | null;
      individuals: string | null;
      batesReferences: string | null;
      documentType: string | null;
    }>
  ): Promise<Array<string[]>> {
    if (events.length <= 1) return [];

    const eventList = events.map((e, i) =>
      `[${i}] id=${e.id} | time=${e.time || "?"} | ${e.summary} | bates=${e.batesReferences || "?"} | type=${e.documentType || "?"}`
    ).join("\n");

    const prompt = `You are deduplicating a legal case timeline. Below are ${events.length} events from the SAME DATE but extracted from DIFFERENT source documents. Some of these describe the SAME real-world incident and should be merged into one timeline entry.

Events:
${eventList}

Group events that describe the SAME incident. Two events are the same incident if they refer to the same action at the same time and place, even if described differently or from different document types (e.g., an incident report and a medical exam of the same event, or a complaint filing and the response to it).

Do NOT merge events that happen at different times on the same day, or events that are genuinely different actions (e.g., a morning check-in and an afternoon incident).

Respond with a JSON array of groups. Each group is an array of event indices (the [N] numbers above). Only include groups with 2+ events — singletons don't need merging.

\`\`\`json
[[0, 2, 5], [1, 3]]
\`\`\`

If no events should be merged, respond with an empty array: \`[]\``;

    const resp = await fetch(ANTHROPIC_API, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2048,
        messages: [
          { role: "user", content: prompt },
        ],
      }),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(
        `Claude API error ${resp.status}: ${text}`
      );
    }

    const data = (await resp.json()) as {
      content: Array<{ text: string }>;
    };
    const response = data.content[0]?.text || "[]";
    const match = response.match(
      /```json\s*([\s\S]*?)```/
    );
    const jsonStr = match ? match[1] : response;

    try {
      const groups = JSON.parse(jsonStr);
      if (!Array.isArray(groups)) return [];
      // Convert index groups to ID groups
      return groups
        .filter(
          (g: unknown) =>
            Array.isArray(g) && g.length >= 2
        )
        .map((g: number[]) =>
          g
            .map((idx) => events[idx]?.id)
            .filter(Boolean)
        );
    } catch {
      console.error(
        "Failed to parse merge groups:",
        response.slice(0, 200)
      );
      return [];
    }
  }
}
