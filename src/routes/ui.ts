import { Hono } from "hono";
import { html, raw } from "hono/html";
import {
  Env,
  CaseRow,
  DocumentRow,
} from "../types.js";
import { GoogleDriveService } from "../services/google-drive.js";
import { logger } from "../services/logger.js";
import { externalUrl } from "../services/url.js";
import { formatBates } from "../services/bates.js";

const ui = new Hono<{ Bindings: Env }>();

// Environment label shown as a prefix on the browser tab
// title everywhere except production. NODE_ENV=production
// on Render (set in render.yaml) — anywhere else gets a
// bracketed tag so it's obvious which environment you're
// looking at when tabs are mixed. Override with ENV_LABEL
// if you spin up a named staging instance.
const ENV_LABEL =
  process.env.NODE_ENV === "production"
    ? ""
    : process.env.ENV_LABEL || "LOCAL";

// ── Layout helper ─────────────────────────────────────

function layout(title: string, content: string) {
  const tabTitle = ENV_LABEL
    ? `[${ENV_LABEL}] ${title} - Scire`
    : `${title} - Scire`;
  return html`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${tabTitle}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html { height: 100%; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI",
        Roboto, sans-serif;
      margin: 0; padding: 0;
      background: #f5f5f5; color: #1a1a1a;
      line-height: 1.5;
      min-height: 100%; display: flex; flex-direction: column;
    }
    .topnav {
      background: #1a1a2e; color: #fff; padding: 0.75rem 1.5rem;
      display: flex; align-items: center; gap: 2rem;
      position: sticky; top: 0; z-index: 100;
    }
    .topnav a { color: #a8b2d1; text-decoration: none; font-size: 0.9rem; }
    .topnav a:hover { color: #fff; }
    .topnav .brand { font-weight: 700; font-size: 1.1rem; color: #fff; letter-spacing: 0.05em; }
    .container { max-width: 1600px; margin: 0 auto; padding: 1.5rem; flex: 1; width: 100%; }
    h1 { font-size: 1.5rem; margin: 0 0 1rem; }
    h2 { font-size: 1.2rem; margin: 1.5rem 0 0.75rem; }
    table {
      width: 100%; border-collapse: collapse; background: #fff;
      border-radius: 8px; overflow: hidden;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1);
    }
    th, td {
      padding: 0.6rem 0.75rem; text-align: left;
      border-bottom: 1px solid #eee; font-size: 0.85rem;
    }
    th { background: #f8f9fa; font-weight: 600; position: sticky; top: 0; }
    tr:hover td { background: #f8f9fb; }
    .badge {
      display: inline-block; padding: 0.15rem 0.5rem;
      border-radius: 12px; font-size: 0.75rem; font-weight: 600;
    }
    .badge-ok { background: #d4edda; color: #155724; }
    .badge-warn { background: #fff3cd; color: #856404; }
    .badge-err { background: #f8d7da; color: #721c24; }
    .badge-pending { background: #e2e3e5; color: #383d41; }
    .badge-processing { background: #cce5ff; color: #004085; }
    .btn {
      display: inline-block; padding: 0.4rem 0.9rem;
      background: #1a1a2e; color: #fff; border: none;
      border-radius: 6px; font-size: 0.8rem; cursor: pointer;
      text-decoration: none;
    }
    .btn:hover { background: #2d2d4e; }
    .btn-sm { padding: 0.25rem 0.6rem; font-size: 0.75rem; }
    .btn-danger { background: #c0392b; }
    .btn-outline {
      background: transparent; color: #1a1a2e;
      border: 1px solid #1a1a2e;
    }
    .card {
      background: #fff; border-radius: 8px; padding: 1.25rem;
      box-shadow: 0 1px 3px rgba(0,0,0,0.1); margin-bottom: 1rem;
    }
    .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 1rem; margin-bottom: 1.5rem; }
    .stat { text-align: center; }
    .stat-value { font-size: 2rem; font-weight: 700; color: #1a1a2e; }
    .stat-label { font-size: 0.8rem; color: #666; }
    .flag { color: #c0392b; font-weight: 600; }
    .sortable { cursor: pointer; user-select: none; }
    .sortable:hover { background: #e8e9ed; }
    .sort-arrow { color: #aaa; font-size: 0.75rem; margin-left: 2px; }
    .sort-arrow.active { color: #1a1a2e; }
    .case-subnav {
      display: flex; align-items: center; gap: 0;
      background: #fff;
      border: 1px solid #ddd; border-radius: 8px;
      margin-bottom: 1.25rem;
      overflow: hidden;
    }
    .case-subnav a {
      padding: 0.6rem 1.25rem; font-size: 0.9rem; font-weight: 500;
      color: #555; text-decoration: none;
      border-right: 1px solid #eee;
    }
    .case-subnav a:last-child { border-right: none; }
    .case-subnav a:hover { background: #f5f5f5; color: #1a1a2e; }
    .case-subnav a.active {
      background: #1a1a2e; color: #fff; font-weight: 600;
    }
    form { margin: 0; }
    input, select, textarea {
      padding: 0.4rem 0.6rem; border: 1px solid #ccc;
      border-radius: 4px; font-size: 0.85rem; width: 100%;
    }
    label { display: block; font-size: 0.85rem; font-weight: 600; margin-bottom: 0.25rem; }
    .form-group { margin-bottom: 0.75rem; }
    .flex { display: flex; gap: 1rem; align-items: center; }
    .flex-between { display: flex; justify-content: space-between; align-items: center; }
    .text-muted { color: #888; font-size: 0.85rem; }
    .truncate { max-width: 300px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    /* Timeline table columns */
    #timeline-table { width: 100%; table-layout: fixed; }
    #timeline-table th:nth-child(1) { width: 85px; }  /* Date */
    #timeline-table th:nth-child(2) { width: 60px; }  /* Time */
    #timeline-table th:nth-child(3) { width: 150px; } /* Event */
    #timeline-table th:nth-child(4) { width: 35%; }    /* Notes */
    #timeline-table th:nth-child(5) { width: 130px; } /* Individuals */
    #timeline-table th:nth-child(6) { width: 90px; }  /* Doc Type */
    #timeline-table th:nth-child(7) { width: 140px; }  /* Bates */
    .tl-td-date { white-space: nowrap; font-size: 0.85rem; }
    .tl-td-time { white-space: nowrap; font-size: 0.85rem; }
    .tl-td-event { font-size: 0.85rem; overflow: hidden; text-overflow: ellipsis; }
    .tl-td-notes { font-size: 0.82rem; line-height: 1.4; overflow-wrap: break-word; }
    .tl-td-people { font-size: 0.82rem; overflow-wrap: break-word; }
    .tl-td-doctype { font-size: 0.8rem; }
    .tl-td-bates { font-family: monospace; font-size: 0.8rem; color: #0066cc; word-break: break-word; }
    /* Apple-style toggle switch */
    .toggle { position: relative; display: inline-block; width: 42px; height: 24px; flex-shrink: 0; }
    .toggle input { opacity: 0; width: 0; height: 0; }
    .toggle .slider {
      position: absolute; inset: 0; background: #ccc; border-radius: 24px;
      transition: background 0.2s;
    }
    .toggle .slider::before {
      content: ""; position: absolute; left: 2px; top: 2px;
      width: 20px; height: 20px; background: #fff; border-radius: 50%;
      transition: transform 0.2s;
      box-shadow: 0 1px 3px rgba(0,0,0,0.2);
    }
    .toggle input:checked + .slider { background: #34c759; }
    .toggle input:checked + .slider::before { transform: translateX(18px); }
    /* Bates deeplinks */
    .bates-link {
      color: #0066cc; text-decoration: none;
      font-family: monospace; font-size: 0.85rem;
      cursor: pointer;
    }
    .tl-td-bates .bates-link { display: block; }
    .bates-editable { cursor: pointer; }
    .bates-editable:hover { background: #f0f4ff; border-radius: 3px; }
    .bates-link:hover { text-decoration: underline; }
    /* PDF drawer — true split-screen */
    #pdf-drawer {
      position: fixed; top: 0; right: 0; bottom: 0;
      width: 45%;
      background: #fff; border-left: 2px solid #ddd;
      z-index: 200; display: none;
      flex-direction: column;
    }
    #pdf-drawer.open { display: flex; }
    #pdf-drawer-header {
      display: flex; align-items: center;
      justify-content: space-between;
      padding: 0.75rem 1rem;
      background: #1a1a2e; color: #fff;
      font-size: 0.85rem; flex-shrink: 0;
    }
    #pdf-drawer-header button {
      background: none; border: none; color: #a8b2d1;
      cursor: pointer; font-size: 1rem; padding: 0 0.3rem;
    }
    #pdf-drawer-header button:hover { color: #fff; }
    #pdf-drawer-title {
      flex: 1; overflow: hidden; text-overflow: ellipsis;
      white-space: nowrap; margin-right: 0.5rem;
    }
    #pdf-iframe {
      flex: 1; border: none; width: 100%;
    }
    body.drawer-open { overflow-x: hidden; }
    body.drawer-open .topnav { width: 55%; }
    body.drawer-open .container {
      width: 55%; max-width: none;
      margin-left: 0; margin-right: 0;
      padding-left: 1rem; padding-right: 0.75rem;
    }
    body.drawer-open footer { width: 55%; }
    body.drawer-open table th,
    body.drawer-open table td { white-space: normal; word-break: break-word; }
    body.drawer-open #timeline-table { table-layout: fixed; }
    body.drawer-open #timeline-table th:nth-child(1) { width: 80px; }   /* Date — enough for MM/DD/YYYY */
    body.drawer-open #timeline-table th:nth-child(2) { width: 45px; }   /* Time — enough for HH:MM */
    body.drawer-open #timeline-table th:nth-child(3) { width: 130px; }  /* Event */
    body.drawer-open #timeline-table th:nth-child(4) { width: auto; }   /* Notes — all remaining */
    body.drawer-open #timeline-table th:nth-child(5) { width: 100px; }  /* Individuals */
    body.drawer-open #timeline-table th:nth-child(6) { width: 75px; }   /* Doc Type */
    body.drawer-open #timeline-table th:nth-child(7) { width: 105px; }  /* Bates */
    body.drawer-open .tl-td-doctype { font-size: 0.7rem; }
    @media (max-width: 1000px) {
      #pdf-drawer { width: 100%; }
      body.drawer-open .topnav { width: 100%; }
      body.drawer-open .container { width: 100%; }
      body.drawer-open footer { width: 100%; }
    }
    @media (max-width: 768px) {
      .stats { grid-template-columns: repeat(2, 1fr); }
      table { font-size: 0.75rem; }
    }
  </style>
</head>
<body>
  <nav class="topnav">
    <span class="brand">SCIRE</span>
    <a href="/">Cases</a>
    <a href="/queue">Queue</a>
    <a href="/settings">Settings</a>
  </nav>
  <div class="container">
    ${raw(content)}
  </div>
  <footer style="text-align:center;padding:1.5rem 1rem 2rem;color:#999;font-size:0.75rem">
    Scire uses AI, and it can make mistakes. Double-check all responses yourself.
  </footer>
  <div id="pdf-drawer">
    <div id="pdf-drawer-header">
      <span id="pdf-drawer-title"></span>
      <button onclick="popOutDrawer()" title="Open in new tab">&#8599;</button>
      <button onclick="closeDrawer()" title="Close">&times;</button>
    </div>
    <iframe id="pdf-iframe"></iframe>
    <div style="padding:0.3rem 0.75rem;background:#f8f9fa;border-top:1px solid #eee;font-size:0.7rem;color:#999;text-align:center;flex-shrink:0">
      File viewer is an experimental feature
    </div>
  </div>
  <script>
    async function apiPost(url, body) {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      if (resp.ok) location.reload();
      else alert('Error: ' + await resp.text());
    }
    async function apiPut(url, body) {
      const resp = await fetch(url, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (resp.ok) location.reload();
      else alert('Error: ' + await resp.text());
    }
    async function apiDelete(url) {
      if (!confirm('Are you sure?')) return;
      const resp = await fetch(url, { method: 'DELETE' });
      if (resp.ok) location.reload();
      else alert('Error: ' + await resp.text());
    }
    async function toggleBatesRange(docId, enabled) {
      var msg = enabled
        ? 'Re-enable Bates extraction for this document?'
        : 'Mark this document as having no Bates stamps?';
      if (!confirm(msg)) { document.getElementById('bates-toggle').checked = !enabled; return; }
      await apiPut('/api/documents/' + docId + '/bates-range', { hasBatesRange: enabled });
    }
    async function ignoreDoc(docId, redirectTo) {
      if (!confirm('Ignore this file? All OCR, Bates data, and timeline entries for it will be deleted from the database. This does NOT remove the file from Google Drive — delete it there too or it will be re-ingested on next sync.')) return;
      const resp = await fetch('/api/documents/' + docId, { method: 'DELETE' });
      if (resp.ok) {
        if (redirectTo) window.location.href = redirectTo;
        else location.reload();
      } else {
        alert('Error: ' + await resp.text());
      }
    }
    function localTime(utc) {
      if (!utc) return '';
      var d = new Date(utc.replace(' ', 'T') + 'Z');
      if (isNaN(d)) return utc;
      return d.toLocaleString();
    }
    document.querySelectorAll('time[data-utc]').forEach(function(el) {
      el.textContent = localTime(el.getAttribute('data-utc'));
    });

    // ── PDF drawer ────────────────────────────────────
    var _drawerDocId = null;
    var _drawerPdfUrl = null;
    function openDrawer(docId, pageNumber, title) {
      var drawer = document.getElementById('pdf-drawer');
      var iframe = document.getElementById('pdf-iframe');
      var titleEl = document.getElementById('pdf-drawer-title');
      titleEl.textContent = title || '';
      var url = '/api/documents/' + docId + '/pdf#page=' + pageNumber;
      _drawerPdfUrl = url;
      if (_drawerDocId === docId) {
        // Same doc — just update the hash
        try {
          iframe.contentWindow.location.hash = '#page=' + pageNumber;
        } catch(e) {
          iframe.src = url;
        }
      } else {
        iframe.src = url;
        _drawerDocId = docId;
      }
      drawer.classList.add('open');
      document.body.classList.add('drawer-open');
    }
    function closeDrawer() {
      var drawer = document.getElementById('pdf-drawer');
      drawer.classList.remove('open');
      document.body.classList.remove('drawer-open');
      _drawerDocId = null;
    }
    function popOutDrawer() {
      if (_drawerPdfUrl) window.open(_drawerPdfUrl, '_blank');
    }
    // Delegated click handler for .bates-link
    document.body.addEventListener('click', async function(e) {
      var link = e.target.closest('.bates-link');
      if (!link) return;
      e.preventDefault();
      var ref = link.getAttribute('data-ref');
      var caseId = link.getAttribute('data-case');
      var docId = link.getAttribute('data-doc-id') || '';
      if (!ref || !caseId) return;
      try {
        var url = '/api/bates/resolve?ref=' + encodeURIComponent(ref) + '&case=' + encodeURIComponent(caseId);
        if (docId) url += '&docId=' + encodeURIComponent(docId);
        var resp = await fetch(url);
        if (!resp.ok) { console.warn('Bates resolve failed:', resp.status); return; }
        var data = await resp.json();
        openDrawer(data.documentId, data.pageNumber, ref);
      } catch(err) {
        console.error('Bates link error:', err);
      }
    });
  </script>
</body>
</html>`;
}

function statusBadge(status: string) {
  const cls =
    status === "completed"
      ? "badge-ok"
      : status === "error"
        ? "badge-err"
        : status === "processing"
          ? "badge-processing"
          : "badge-pending";
  return `<span class="badge ${cls}">${status}</span>`;
}

function caseSubnav(
  caseId: string,
  caseName: string,
  active:
    | "overview"
    | "files"
    | "search"
    | "events"
    | "timeline"
    | "individuals"
    | "config",
  docId?: string
): string {
  const tab = (
    label: string,
    href: string,
    key: string
  ) =>
    `<a href="${href}" class="${active === key ? "active" : ""}">${label}</a>`;

  return `
    <div style="margin-bottom:0.25rem">
      <h1 style="margin-bottom:0.25rem">${escapeHtml(caseName)}${docId ? "" : ""}</h1>
    </div>
    <nav class="case-subnav">
      ${tab("Overview", `/cases/${caseId}/overview`, "overview")}
      ${tab("Files", `/cases/${caseId}`, "files")}
      ${tab("Search", `/cases/${caseId}/search`, "search")}
      ${tab("Evidence Timeline", `/cases/${caseId}/timeline`, "timeline")}
      ${tab("Individuals", `/cases/${caseId}/individuals`, "individuals")}
      ${tab("Config", `/cases/${caseId}/config`, "config")}
    </nav>`;
}

function escapeHtml(str: string | null | undefined): string {
  if (!str) return "";
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Wrap page references in clickable links.
// Matches Bates: "000416", "D 416", "ACME MED. 000600"
// Matches filename refs: "Production Letter p.2"
function batesLinked(
  text: string,
  caseId: string,
  docId?: string
): string {
  if (!text) return "";

  function makeLink(ref: string, display: string): string {
    const attrs = [
      `href="/api/bates/resolve?ref=${encodeURIComponent(ref)}&case=${encodeURIComponent(caseId)}"`,
      `class="bates-link"`,
      `data-ref="${escapeAttr(ref)}"`,
      `data-case="${escapeAttr(caseId)}"`,
    ];
    if (docId) {
      attrs.push(
        `data-doc-id="${escapeAttr(docId)}"`
      );
    }
    return `<a ${attrs.join(" ")}>${escapeHtml(display)}</a>`;
  }

  // First: match "filename p.N" references
  let result = text.replace(
    /([A-Za-z0-9][A-Za-z0-9 ._-]+?)\s+p\.(\d+)/g,
    (match) => makeLink(match.trim(), match.trim())
  );

  // Then: match Bates numbers (including underscored
  // prefixes like DEF_XYZ_)
  result = result.replace(
    /\b([A-Z][A-Z._\s]*?)?\s*(\d{4,6})\b/gi,
    (match, prefix, digits) => {
      // Skip if already inside an <a> tag
      if (match.includes("</a>") || match.includes("href")) {
        return match;
      }
      const num = parseInt(digits, 10);
      if (!prefix && digits.length <= 4 && num < 2100) {
        return escapeHtml(match);
      }
      return makeLink(match.trim(), match.trim());
    }
  );

  return result;
}

// For timeline Bates column: split on semicolons or
// where refs are jammed together (e.g. DEF_XYZ_0353DEF_XYZ_0354),
// link each ref, return as separate block elements.
function batesLinkedList(
  text: string,
  caseId: string,
  docId?: string
): string {
  if (!text) return "";
  // Split jammed refs: insert semicolon before uppercase
  // prefix that follows a digit (e.g. "0353DEF" → "0353; DEF")
  const separated = text
    .replace(/(\d)([A-Z]{2,})/g, "$1; $2")
    .split(/\s*;\s*/)
    .filter(Boolean);
  return separated
    .map((ref) => batesLinked(ref.trim(), caseId, docId))
    .join("");
}

function renderValidationNotes(
  notesJson: string | null | undefined
): string {
  if (!notesJson) return "";
  let notes: Array<{
    type: string;
    pages: number[];
    detail?: string;
    segments?: Array<{
      startPage: number;
      endPage: number;
      startSeq: number;
      endSeq: number;
      offset: number;
    }>;
  }>;
  try {
    notes = JSON.parse(notesJson);
  } catch {
    return "";
  }
  if (!Array.isArray(notes) || notes.length === 0)
    return "";

  const labels: Record<string, string> = {
    text_sweep_recovered:
      "Bates recovered from OCR text",
    text_sweep_corrected:
      "Bates corrected (OCR model was wrong)",
    inferred: "Bates inferred from neighboring pages",
    unstamped_page_accepted:
      "Page legitimately unstamped (tight bracketing sequence)",
    multi_segment:
      "Multi-range document (Bates sub-ranges)",
  };

  const items = notes
    .map((n) => {
      const label = labels[n.type] || n.type;
      const pageList =
        n.pages.length <= 20
          ? n.pages.map((p) => "p" + p).join(", ")
          : n.pages.slice(0, 20).map((p) => "p" + p).join(", ") +
            ` … (+${n.pages.length - 20} more)`;
      const segmentsHtml =
        n.type === "multi_segment" && n.segments
          ? `<div style="font-size:0.8rem;color:#555;margin-top:0.25rem">${n.segments
              .map(
                (s) =>
                  `pp ${s.startPage}–${s.endPage} → Bates ${s.startSeq}–${s.endSeq}`
              )
              .join(" · ")}</div>`
          : "";
      return `<li style="margin-bottom:0.5rem">
        <div><strong>${escapeHtml(label)}</strong> <span class="text-muted">(${n.pages.length} page${n.pages.length === 1 ? "" : "s"})</span></div>
        ${segmentsHtml}
        <div style="font-size:0.8rem;color:#555">${pageList}</div>
        ${n.detail ? `<div style="font-size:0.8rem;color:#777;margin-top:0.25rem">${escapeHtml(n.detail)}</div>` : ""}
      </li>`;
    })
    .join("");

  return `<div class="card" style="border-left:4px solid #e67e22;background:#fff9f0">
    <div style="font-weight:600;margin-bottom:0.5rem">⚠ Validation notes</div>
    <div style="font-size:0.8rem;color:#555;margin-bottom:0.5rem">The strict page↔Bates 1:1 sequence has deviations on this document. Each was recorded below; verify before relying on Bates-based citations.</div>
    <ul style="margin:0;padding-left:1.25rem">${items}</ul>
  </div>`;
}

function mdToHtml(md: string): string {
  let html = escapeHtml(md);
  // Bold
  html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
  // Italic
  html = html.replace(/\*(.+?)\*/g, "<em>$1</em>");
  // Unordered list items
  html = html.replace(
    /^[-*] (.+)$/gm,
    "<li>$1</li>"
  );
  html = html.replace(
    /(<li>.*<\/li>\n?)+/g,
    (m) => `<ul>${m}</ul>`
  );
  // Paragraphs
  html = html
    .split(/\n{2,}/)
    .map((p) => {
      p = p.trim();
      if (!p || p.startsWith("<ul>") || p.startsWith("<li>")) return p;
      return `<p>${p}</p>`;
    })
    .join("\n");
  // Line breaks within paragraphs
  html = html.replace(/\n/g, "<br>");
  return html;
}

function formatDate(iso: string | null): string {
  if (!iso) return "";
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return escapeHtml(iso);
  return `${m[2]}/${m[3]}/${m[1]}`;
}

function escapeAttr(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// ── Dashboard ─────────────────────────────────────────

ui.get("/", async (c) => {
  const cases = await c.env.DB
    .prepare(
      "SELECT * FROM cases ORDER BY created_at DESC"
    )
    .all<CaseRow>();

  let casesHtml = "";
  for (const cs of cases.results || []) {
    const stats = await c.env.DB
      .prepare(
        `SELECT
           COUNT(*) as total,
           SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) as done,
           SUM(CASE WHEN status = 'error' THEN 1 ELSE 0 END) as errors,
           SUM(CASE WHEN pipeline_stage IN ('bates_validated','ready')
             THEN 1 ELSE 0 END) as validated,
           SUM(CASE WHEN pipeline_stage = 'ready'
             THEN 1 ELSE 0 END) as ready,
           SUM(page_count) as pages
         FROM documents WHERE case_id = ?`
      )
      .bind(cs.id)
      .first<{
        total: number;
        done: number;
        errors: number;
        validated: number;
        ready: number;
        pages: number;
      }>();

    const hasOverview = await c.env.DB
      .prepare(
        "SELECT COUNT(*) as cnt FROM case_overviews WHERE case_id = ?"
      )
      .bind(cs.id)
      .first<{ cnt: number }>();

    const hasTimeline = await c.env.DB
      .prepare(
        "SELECT COUNT(*) as cnt FROM case_timeline WHERE case_id = ?"
      )
      .bind(cs.id)
      .first<{ cnt: number }>();

    const total = stats?.total || 0;
    const done = stats?.done || 0;
    const errors = stats?.errors || 0;
    const validated = stats?.validated || 0;
    const ready = stats?.ready || 0;
    const pages = stats?.pages || 0;

    // Pipeline step indicators
    const step = (
      label: string,
      isDone: boolean,
      isError?: boolean,
      isActive?: boolean
    ) => {
      const cls = isError
        ? "step err"
        : isDone
          ? "step done"
          : isActive
            ? "step active"
            : "step";
      return `<span class="${cls}">${label}</span>`;
    };

    const allSynced = total > 0;
    const allOcrd = done === total && total > 0;
    const allValidated = validated === total && total > 0;
    const allReady = ready === total && total > 0;
    const ocrInProgress =
      allSynced && !allOcrd && errors === 0;

    const pipelineHtml = `
      <div class="case-pipeline">
        ${step("Synced", allSynced)}
        ${step("OCR", allOcrd, false, ocrInProgress)}
        ${step("Bates validated", allValidated)}
        ${step("Ready", allReady)}
        ${step("Timeline", (hasTimeline?.cnt || 0) > 0)}
        ${step("Overview", (hasOverview?.cnt || 0) > 0)}
        ${errors > 0 ? step(`${errors} error${errors > 1 ? "s" : ""}`, false, true) : ""}
      </div>`;

    casesHtml += `
      <a href="/cases/${cs.id}/overview" class="case-card">
        <div class="case-card-head">
          <div class="case-card-name">${escapeHtml(cs.name)}</div>
          <span class="case-card-arrow">→</span>
        </div>
        ${cs.description ? `<div class="case-card-desc">${escapeHtml(cs.description)}</div>` : ""}
        <div class="case-card-stats">
          <div><span class="n">${total}</span><span class="l">docs</span></div>
          <div><span class="n">${pages.toLocaleString()}</span><span class="l">pages</span></div>
          <div><span class="n">${done}/${total}</span><span class="l">processed</span></div>
        </div>
        ${pipelineHtml}
      </a>`;
  }

  const content = `
    <div class="dashboard-grid" id="dashboard-grid">
      <div class="dashboard-main">
        <div class="flex-between" style="margin-bottom:1rem">
          <h1 style="margin:0">Cases</h1>
          <button class="btn btn-add-case" onclick="toggleNewCase()">
            <span class="plus">+</span> Add case
          </button>
        </div>
        <div class="cases-grid">
          ${casesHtml || '<p class="text-muted" style="grid-column:1/-1">No cases yet. Click “Add case” to create one.</p>'}
        </div>
      </div>
      <aside class="dashboard-side" id="new-case-panel" style="display:none">
        <div class="card" style="margin-bottom:0">
          <div class="flex-between" style="margin-bottom:0.5rem">
            <strong style="font-size:0.95rem">New case</strong>
            <button class="btn btn-sm btn-outline" onclick="toggleNewCase()" title="Close">✕</button>
          </div>
          <form onsubmit="event.preventDefault(); createCase();">
            <div class="form-group" style="margin-bottom:0.5rem">
              <label>Name</label>
              <input id="case-name" placeholder="e.g., Doe v. State" required />
            </div>
            <div class="form-group" style="margin-bottom:0.5rem">
              <label>Google Drive folder</label>
              <input id="case-folder" placeholder="Folder URL or ID" required />
            </div>
            <div class="form-group" style="margin-bottom:0.75rem">
              <label>Description <span class="text-muted" style="font-weight:400">(optional)</span></label>
              <input id="case-desc" placeholder="Short description" />
            </div>
            <div class="flex" style="gap:0.5rem">
              <button type="submit" class="btn btn-sm">Create case</button>
              <button type="button" class="btn btn-sm btn-outline" onclick="toggleNewCase()">Cancel</button>
            </div>
          </form>
        </div>
      </aside>
    </div>

    <style>
      .dashboard-grid {
        display: grid;
        grid-template-columns: 1fr;
        gap: 1rem;
        align-items: start;
      }
      .dashboard-grid.with-side {
        grid-template-columns: 1fr 340px;
      }
      .dashboard-side { position: sticky; top: 1rem; }
      .btn-add-case {
        background: #1a1a2e;
        color: #fff;
        border: none;
        padding: 0.6rem 1.25rem;
        font-size: 0.95rem;
        font-weight: 600;
        border-radius: 8px;
        cursor: pointer;
        display: inline-flex;
        align-items: center;
        gap: 0.4rem;
        box-shadow: 0 2px 6px rgba(26,26,46,0.25);
        transition: background 0.15s, box-shadow 0.15s, transform 0.1s;
      }
      .btn-add-case:hover {
        background: #2d2d4e;
        box-shadow: 0 4px 12px rgba(26,26,46,0.35);
        transform: translateY(-1px);
      }
      .btn-add-case:active { transform: translateY(0); }
      .btn-add-case .plus {
        font-size: 1.25rem; font-weight: 400; line-height: 1;
        display: inline-block; margin-top: -2px;
      }
      .cases-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
        gap: 0.75rem;
      }
      .case-card {
        display: flex; flex-direction: column;
        padding: 0.85rem 1rem 0.75rem;
        background: #fff;
        border-radius: 8px;
        box-shadow: 0 1px 3px rgba(0,0,0,0.08);
        border-left: 3px solid #1a1a2e;
        text-decoration: none;
        color: inherit;
        transition: box-shadow 0.1s, transform 0.1s;
        min-height: 140px;
      }
      .case-card:hover {
        box-shadow: 0 4px 12px rgba(0,0,0,0.15);
        transform: translateY(-1px);
      }
      .case-card-head {
        display: flex; justify-content: space-between; align-items: baseline;
        gap: 0.5rem; margin-bottom: 0.15rem;
      }
      .case-card-name {
        font-weight: 600; font-size: 1rem; color: #1a1a2e;
        overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
      }
      .case-card-arrow { color: #aaa; font-size: 0.85rem; }
      .case-card-desc {
        font-size: 0.8rem; color: #777; margin-bottom: 0.6rem;
        overflow: hidden; text-overflow: ellipsis;
        display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical;
      }
      .case-card-stats {
        display: flex; gap: 1.2rem; margin-top: auto; padding: 0.5rem 0;
        border-top: 1px solid #f0f0f0;
      }
      .case-card-stats > div { display: flex; flex-direction: column; }
      .case-card-stats .n { font-size: 1.1rem; font-weight: 700; color: #1a1a2e; line-height: 1.1; }
      .case-card-stats .l { font-size: 0.7rem; color: #888; text-transform: uppercase; letter-spacing: 0.03em; }
      .case-pipeline {
        display: flex; gap: 0.25rem; flex-wrap: wrap;
        padding: 0.4rem 0; margin-top: auto;
      }
      .case-pipeline .step {
        font-size: 0.65rem; padding: 0.12rem 0.45rem;
        border-radius: 3px; background: #e8e9ed; color: #999;
        font-weight: 500;
      }
      .case-pipeline .step.done {
        background: #d4edda; color: #155724;
      }
      .case-pipeline .step.active {
        background: #cce5ff; color: #004085;
      }
      .case-pipeline .step.err {
        background: #f8d7da; color: #721c24;
      }
      @media (max-width: 800px) {
        .dashboard-grid.with-side { grid-template-columns: 1fr; }
      }
    </style>

    <script>
      function toggleNewCase() {
        var panel = document.getElementById('new-case-panel');
        var grid = document.getElementById('dashboard-grid');
        var showing = panel.style.display !== 'none';
        if (showing) {
          panel.style.display = 'none';
          grid.classList.remove('with-side');
        } else {
          panel.style.display = '';
          grid.classList.add('with-side');
          setTimeout(function() {
            var f = document.getElementById('case-name');
            if (f) f.focus();
          }, 0);
        }
      }
      async function createCase() {
        const resp = await fetch('/api/cases', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: document.getElementById('case-name').value,
            googleDriveFolderId: document.getElementById('case-folder').value,
            description: document.getElementById('case-desc').value || undefined,
          }),
        });
        if (resp.ok) {
          const data = await resp.json();
          window.location.href = '/cases/' + data.id + '/overview';
        } else {
          alert('Error: ' + await resp.text());
        }
      }
    </script>`;

  return c.html(layout("Dashboard", content));
});

// ── Case Detail (live-updating) ───────────────────────

ui.get("/cases/:id", async (c) => {
  const caseRow = await c.env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(c.req.param("id"))
    .first<CaseRow>();

  if (!caseRow) return c.text("Case not found", 404);

  const content = `
    ${caseSubnav(caseRow.id, caseRow.name, "files")}

    <div id="progress-banner"></div>

    <div id="activity-log" class="card" style="display:none;border-left:4px solid #004085;margin-bottom:1rem">
      <strong style="font-size:0.85rem">Activity</strong>
      <div id="log-entries" style="font-size:0.8rem;color:#555;margin-top:0.25rem;max-height:100px;overflow:auto"></div>
    </div>

    <table>
      <thead>
        <tr>
          <th class="sortable" onclick="sortDocs('filename')">Filename <span id="sort-filename" class="sort-arrow">⇅</span></th>
          <th class="sortable" onclick="sortDocs('type')">Type <span id="sort-type" class="sort-arrow">⇅</span></th>
          <th class="sortable" onclick="sortDocs('pages')">Pages <span id="sort-pages" class="sort-arrow">⇅</span></th>
          <th class="sortable" onclick="sortDocs('status')">Status <span id="sort-status" class="sort-arrow">⇅</span></th>
          <th>Size</th>
          <th>Event Tags</th>
          <th>Actions</th>
        </tr>
      </thead>
      <tbody id="doc-table-body">
        <tr><td colspan="7" class="text-muted">Loading...</td></tr>
      </tbody>
    </table>

    <script>
      var CASE_ID = '${caseRow.id}';
      var pollTimer = null;
      var wasActive = true;
      var lastData = null;
      var currentSort = null;
      var sortDir = 'asc';

      function sortDocs(col) {
        if (currentSort === col) {
          sortDir = sortDir === 'asc' ? 'desc' : 'asc';
        } else {
          currentSort = col;
          sortDir = col === 'pages' ? 'desc' : 'asc';
        }
        // Update sort indicators
        ['filename', 'type', 'pages', 'status'].forEach(function(c) {
          var el = document.getElementById('sort-' + c);
          if (el) {
            el.textContent = c === currentSort ? (sortDir === 'asc' ? '▲' : '▼') : '⇅';
            el.className = c === currentSort ? 'sort-arrow active' : 'sort-arrow';
          }
        });
        if (lastData) renderDocs(lastData);
      }

      function statusBadge(s) {
        var cls = s === 'completed' ? 'badge-ok'
          : s === 'error' ? 'badge-err'
          : s === 'processing' ? 'badge-processing'
          : 'badge-pending';
        return '<span class="badge ' + cls + '">' + s + '</span>';
      }

      function esc(s) {
        if (!s) return '';
        var d = document.createElement('div');
        d.textContent = s;
        return d.innerHTML;
      }

      function parseValidationNotes(vn) {
        if (!vn) return null;
        try { return JSON.parse(vn); } catch (e) { return null; }
      }

      function isMultiSegment(vn) {
        var notes = parseValidationNotes(vn);
        if (!Array.isArray(notes)) return false;
        return notes.some(function(n) { return n && n.type === 'multi_segment'; });
      }

      function multiSegmentTitle(vn) {
        var notes = parseValidationNotes(vn);
        if (!Array.isArray(notes)) return '';
        var ms = notes.find(function(n) { return n && n.type === 'multi_segment'; });
        if (!ms || !ms.segments) return 'Multi-range document';
        return 'Multi-range: ' + ms.segments.map(function(s) {
          return 'pp' + s.startPage + '-' + s.endPage + ' (' + s.startSeq + '-' + s.endSeq + ')';
        }).join(', ');
      }

      function poll() {
        fetch('/api/cases/' + CASE_ID + '/live')
          .then(function(r) { return r.json(); })
          .then(function(data) { render(data); })
          .catch(function(e) { console.error('Poll error', e); });
      }

      function applyFilter() {
        if (lastData) renderDocs(lastData);
      }

      function renderDocs(data) {
        var tbody = document.getElementById('doc-table-body');
        if (!data.documents || data.documents.length === 0) {
          tbody.innerHTML = '<tr><td colspan="7" class="text-muted">Waiting for sync results...</td></tr>';
          return;
        }

        var statusOrder = { processing: 0, pending: 1, completed: 2, error: 3 };
        var docs = data.documents.slice().sort(function(a, b) {
          if (currentSort === 'filename') {
            var cmp = (a.filename || '').localeCompare(b.filename || '');
            return sortDir === 'asc' ? cmp : -cmp;
          }
          if (currentSort === 'type') {
            // Empty types sink to the bottom in asc, rise in desc
            var ta = a.document_type || '';
            var tb = b.document_type || '';
            if (!ta && tb) return sortDir === 'asc' ? 1 : -1;
            if (ta && !tb) return sortDir === 'asc' ? -1 : 1;
            var cmp = ta.localeCompare(tb);
            return sortDir === 'asc' ? cmp : -cmp;
          }
          if (currentSort === 'pages') {
            var cmp = (a.page_count || 0) - (b.page_count || 0);
            return sortDir === 'asc' ? cmp : -cmp;
          }
          if (currentSort === 'status') {
            var sa = statusOrder[a.status] !== undefined ? statusOrder[a.status] : 9;
            var sb = statusOrder[b.status] !== undefined ? statusOrder[b.status] : 9;
            var cmp = sa - sb;
            return sortDir === 'asc' ? cmp : -cmp;
          }
          // Default: status asc, then pages desc
          var sa = statusOrder[a.status] !== undefined ? statusOrder[a.status] : 9;
          var sb = statusOrder[b.status] !== undefined ? statusOrder[b.status] : 9;
          if (sa !== sb) return sa - sb;
          return (b.page_count || 0) - (a.page_count || 0);
        });

        tbody.innerHTML = docs.map(function(doc) {
          var tp = doc.total_pages || 0;
          var cp = doc.completed_pages || 0;
          var ep = doc.error_pages || 0;
          var dpct = tp > 0 ? Math.round(cp / tp * 100) : 0;
          var bar = (tp > 0 && doc.status !== 'completed')
            ? '<div style="background:#e2e3e5;border-radius:3px;height:4px;width:60px;display:inline-block;vertical-align:middle;margin-left:6px"><div style="background:#155724;border-radius:3px;height:4px;width:' + dpct + '%"></div></div>'
            : '';
          var size = doc.file_size ? (doc.file_size / 1024 / 1024).toFixed(1) + ' MB' : '-';
          var rowStyle = ep > 0 ? ' style="background:#fff5f5"' : '';
          var tagHtml = '';
          if (doc.tags) {
            var allTags = doc.tags.split(',').map(function(t) { return t.trim(); });
            var unique = allTags.filter(function(t, i) { return allTags.indexOf(t) === i; });
            var shown = unique.slice(0, 3);
            var extra = unique.length - shown.length;
            tagHtml = shown.map(function(t) {
              return '<span class="badge badge-pending" style="margin-right:3px;font-size:0.65rem;padding:0.1rem 0.35rem">' + esc(t) + '</span>';
            }).join('');
            if (extra > 0) tagHtml += '<span class="text-muted" style="font-size:0.75rem">+' + extra + '</span>';
          }
          var pagesLabel = tp > 0 ? cp + '/' + tp : (doc.page_count || '-');
          if (ep > 0) pagesLabel += ' <span style="font-size:0.8em;color:#c0392b">(' + ep + ' err)</span>';
          var typeCell = doc.document_type
            ? '<span class="badge badge-pending" style="font-size:0.7rem;padding:0.15rem 0.5rem">' + esc(doc.document_type) + '</span>'
            : '<span class="text-muted" style="font-size:0.75rem">—</span>';
          return '<tr' + rowStyle + '>'
            + '<td><a href="/documents/' + doc.id + '">' + esc(doc.filename) + '</a></td>'
            + '<td style="white-space:nowrap">' + typeCell + '</td>'
            + '<td style="white-space:nowrap">' + pagesLabel + bar + '</td>'
            + '<td style="white-space:nowrap">' + statusBadge(doc.status === 'completed' && doc.missing_bates > 0 && doc.has_bates_range !== 0 ? 'processing' : doc.status)
            + (doc.has_bates_range === 0 ? ' <span class="badge badge-pending" style="margin-left:4px">No Bates</span>' : '')
            + (doc.has_bates_range !== 0 && (doc.doc_pipeline_stage === 'bates_validated' || doc.doc_pipeline_stage === 'ready') && doc.missing_bates === 0 ? ' <span class="badge badge-ok" style="margin-left:4px" title="Bates validated">BV</span>' : '')
            + (doc.has_bates_range !== 0 && (doc.doc_pipeline_stage === 'bates_failed' || ((doc.doc_pipeline_stage === 'bates_validated' || doc.doc_pipeline_stage === 'ready') && doc.missing_bates > 0)) ? ' <span class="badge badge-err" style="margin-left:4px" title="Bates gaps: ' + doc.missing_bates + ' pages missing">' + (doc.doc_pipeline_stage === 'bates_failed' ? 'BF' : doc.missing_bates + ' gaps') + '</span>' : '')
            + (doc.distinct_offsets > 1 ? ' <span class="badge" style="margin-left:4px;background:#fff3cd;color:#856404;border:1px solid #ffeaa7" title="' + doc.distinct_offsets + ' Bates ranges detected">multi-range</span>' : '')
            + '</td>'
            + '<td style="white-space:nowrap">' + size + '</td>'
            + '<td>' + tagHtml + '</td>'
            + '<td style="white-space:nowrap">'
            + '<button class="btn btn-sm btn-outline" onclick="apiPost(\\'/api/documents/' + doc.id + '/reprocess\\')">Reprocess</button> '
            + '<button class="btn btn-sm btn-danger" onclick="ignoreDoc(\\'' + doc.id + '\\')">Ignore</button>'
            + '</td>'
            + '</tr>';
        }).join('');
      }

      function render(data) {
        lastData = data;
        var s = data.stats || {};
        var p = data.pageStats || {};
        var totalDocs = s.total_documents || 0;
        var completedDocs = s.completed_documents || 0;
        var totalPages = s.total_pages || 0;
        var completedPages = p.completed_pages || 0;
        var errorPages = p.error_pages || 0;
        var pct = totalPages > 0 ? Math.round(completedPages / totalPages * 100) : 0;

        var banner = document.getElementById('progress-banner');
        if (data.is_active) {
          banner.innerHTML = '<div class="card" style="border-left:4px solid #004085">'
            + '<div class="flex-between"><div>'
            + '<strong>Processing...</strong>'
            + '<span class="text-muted" style="margin-left:0.5rem">'
            + completedDocs + '/' + totalDocs + ' documents, '
            + completedPages + '/' + totalPages + ' pages'
            + (errorPages > 0 ? ', <span class="flag">' + errorPages + ' errors</span>' : '')
            + '</span></div><span>' + pct + '%</span></div>'
            + '<div style="background:#e2e3e5;border-radius:4px;height:8px;margin-top:0.5rem">'
            + '<div style="background:#004085;border-radius:4px;height:8px;width:' + pct + '%;transition:width 0.3s"></div>'
            + '</div>'
            + '<div class="text-muted" style="margin-top:0.4rem;font-size:0.8rem">'
            + data.jobs_processing + ' active, ' + data.jobs_pending + ' queued'
            + '</div></div>';
        } else if (totalDocs > 0) {
          banner.innerHTML = '<div class="card" style="border-left:4px solid #155724">'
            + '<strong>Complete.</strong>'
            + '<span class="text-muted" style="margin-left:0.5rem">'
            + totalDocs + ' documents, ' + totalPages + ' pages'
            + '</span></div>';
        } else {
          banner.innerHTML = '<div class="card" style="border-left:4px solid #856404">'
            + '<strong>Syncing with Google Drive...</strong>'
            + '<span class="text-muted" style="margin-left:0.5rem">Discovering files in folder.</span></div>';
        }

        // Activity log
        var logDiv = document.getElementById('activity-log');
        var logEntries = document.getElementById('log-entries');
        if (data.is_active && data.recent_logs && data.recent_logs.length > 0) {
          logDiv.style.display = '';
          logEntries.innerHTML = data.recent_logs.map(function(l) {
            var color = l.level === 'error' ? '#c0392b' : l.level === 'warn' ? '#856404' : '#555';
            return '<div style="color:' + color + '">'
              + '<span style="color:#999">' + localTime(l.created_at) + '</span> '
              + '<strong>[' + esc(l.source) + ']</strong> '
              + esc(l.message) + '</div>';
          }).join('');
        } else {
          logDiv.style.display = 'none';
        }

        renderDocs(data);

        // Schedule next poll
        var interval = data.is_active ? 2000 : 10000;
        if (wasActive !== data.is_active) {
          wasActive = data.is_active;
        }
        clearTimeout(pollTimer);
        pollTimer = setTimeout(poll, interval);
      }

      // Initial load
      poll();
    </script>`;

  return c.html(layout(caseRow.name, content));
});

// ── Document Detail ───────────────────────────────────

ui.get("/documents/:id", async (c) => {
  const doc = await c.env.DB
    .prepare("SELECT * FROM documents WHERE id = ?")
    .bind(c.req.param("id"))
    .first<DocumentRow>();

  if (!doc) return c.text("Document not found", 404);

  const caseRow = await c.env.DB
    .prepare("SELECT name FROM cases WHERE id = ?")
    .bind(doc.case_id)
    .first<{ name: string }>();

  const pages = await c.env.DB
    .prepare(
      `SELECT * FROM pages
       WHERE document_id = ?
       ORDER BY page_number`
    )
    .bind(doc.id)
    .all<{
      id: string;
      page_number: number;
      bates_number: string | null;
      bates_prefix: string | null;
      bates_seq: number | null;
      ocr_confidence: number | null;
      status: string;
      extracted_text: string | null;
      error_message: string | null;
    }>();

  // Detect Bates issues for highlighting — but skip
  // entirely when the operator has marked the doc as
  // non-Bates (has_bates_range = 0). No point flagging
  // "missing Bates" on a doc that has no Bates stamps.
  const allPages = pages.results || [];
  const noBatesRange = !doc.has_bates_range;
  const batesIssues = new Map<number, string>();

  if (!noBatesRange) {
    // Missing Bates on pages that actually have text.
    for (const p of allPages) {
      const hasText =
        p.extracted_text != null &&
        p.extracted_text.trim().length > 0;
      if (
        hasText &&
        !p.bates_number &&
        p.status === "completed"
      ) {
        batesIssues.set(p.page_number, "Missing Bates number");
      }
    }

    // Sequence gaps
    const withBates = allPages
      .filter((p) => p.bates_seq != null)
      .sort((a, b) => a.page_number - b.page_number);
    for (let i = 1; i < withBates.length; i++) {
      const prev = withBates[i - 1];
      const curr = withBates[i];
      const pageGap = curr.page_number - prev.page_number;
      const seqGap = curr.bates_seq! - prev.bates_seq!;
      if (seqGap !== pageGap) {
        batesIssues.set(
          curr.page_number,
          `Sequence gap: expected ${prev.bates_seq! + pageGap}, got ${curr.bates_seq}`
        );
      }
    }

    // Duplicates
    const seenBates = new Map<string, number>();
    for (const p of allPages) {
      if (p.bates_number) {
        if (seenBates.has(p.bates_number)) {
          batesIssues.set(
            p.page_number,
            `Duplicate Bates (also on page ${seenBates.get(p.bates_number)})`
          );
        } else {
          seenBates.set(p.bates_number, p.page_number);
      }
    }
  }
  } // end if (!noBatesRange)

  // Detect Bates range boundaries for visual separators.
  // A new range starts when the offset (bates_seq - page_number)
  // changes between consecutive stamped pages.
  const rangeStarts = new Set<number>();
  if (!noBatesRange) {
    let prevOffset: number | null = null;
    for (const p of allPages) {
      if (p.bates_seq != null) {
        const offset = p.bates_seq - p.page_number;
        if (prevOffset !== null && offset !== prevOffset) {
          rangeStarts.add(p.page_number);
        }
        prevOffset = offset;
      }
    }
  }

  let pagesHtml = "";
  for (const page of allPages) {
    const textPreview = page.extracted_text
      ? escapeHtml(page.extracted_text.slice(0, 120)) + (page.extracted_text.length > 120 ? "..." : "")
      : "-";
    const issue = batesIssues.get(page.page_number);
    const rowStyle = issue
      ? ' style="background:#fff5f5"'
      : "";
    const hasText =
      page.extracted_text != null &&
      page.extracted_text.trim().length > 0;
    const batesDisplay = formatBates(
      page.bates_prefix, page.bates_number
    );
    const viewLink = `<a href="/api/documents/${doc.id}/pdf#page=${page.page_number}" style="color:#0066cc;text-decoration:none" onclick="event.preventDefault();openDrawer('${doc.id}',${page.page_number},'p.${page.page_number}')" title="View page">view</a>`;
    const batesCell = noBatesRange
      ? viewLink
      : `<span class="bates-editable" data-doc="${doc.id}" data-page="${page.page_number}" data-current="${escapeAttr(batesDisplay)}" title="Click to edit">${
          page.bates_number
            ? `<a href="/api/documents/${doc.id}/pdf#page=${page.page_number}" class="bates-link" onclick="event.preventDefault();event.stopPropagation();openDrawer('${doc.id}',${page.page_number},'${escapeAttr(batesDisplay)}')" style="font-family:monospace">${escapeHtml(batesDisplay)}</a>`
            : hasText
              ? '<span style="color:#c0392b;cursor:pointer">missing</span>'
              : '<span class="text-muted" style="cursor:pointer">no text</span>'
        }</span>`;
    if (rangeStarts.has(page.page_number)) {
      const rangeLabel = page.bates_prefix
        ? `${page.bates_prefix} ${page.bates_number}`
        : page.bates_number || "";
      pagesHtml += `
      <tr class="range-separator">
        <td colspan="6" style="background:#eef2ff;padding:0.4rem 0.75rem;font-size:0.75rem;font-weight:600;color:#4a5568;border-top:2px solid #a8b2d1;border-bottom:1px solid #d0d7e8">
          New Bates range starting at ${escapeHtml(rangeLabel)}
        </td>
      </tr>`;
    }
    pagesHtml += `
      <tr${rowStyle} class="page-row" data-page="${page.page_number}" data-bates="${escapeHtml(page.bates_number || "")}">
        <td>
          <button class="history-toggle" data-page="${page.page_number}" style="background:none;border:none;cursor:pointer;font-size:0.9rem;padding:0 0.25rem" title="Show Bates history">▸</button>
          ${page.page_number}
        </td>
        <td>${batesCell}${issue ? ` <span style="font-size:0.7rem;color:#c0392b" title="${escapeHtml(issue)}">⚠</span>` : ""}</td>
        <td>${page.ocr_confidence != null ? (page.ocr_confidence * 100).toFixed(0) + "%" : "-"}</td>
        <td>${statusBadge(page.status)}</td>
        <td class="truncate" title="${escapeHtml(page.extracted_text)}">${textPreview}</td>
        <td>${page.error_message ? `<span class="flag">${escapeHtml(page.error_message)}</span>` : ""}</td>
      </tr>
      <tr class="history-row" id="history-row-${page.page_number}" style="display:none">
        <td colspan="6" style="background:#fafafa;padding:0.5rem 1rem;font-size:0.8rem">
          <div id="history-content-${page.page_number}" class="text-muted">Loading history…</div>
        </td>
      </tr>`;
  }

  const content = `
    ${caseSubnav(doc.case_id, caseRow?.name || "", "files")}
    <div class="flex-between" style="margin-bottom:0.75rem">
      <h2 style="margin:0">${escapeHtml(doc.filename)}</h2>
      <div style="display:flex;gap:0.5rem">
        <button class="btn btn-sm" onclick="apiPost('/api/documents/${doc.id}/reprocess')">Reprocess</button>
        <button class="btn btn-sm btn-danger" onclick="ignoreDoc('${doc.id}', '/cases/${doc.case_id}')">Ignore</button>
      </div>
    </div>

    <div class="card">
      <div class="stats">
        <div class="stat"><div class="stat-value">${doc.page_count || 0}</div><div class="stat-label">Pages</div></div>
        <div class="stat"><div class="stat-value">${statusBadge(doc.status)}</div><div class="stat-label">Status</div></div>
        <div class="stat"><div class="stat-value">${doc.file_size ? (doc.file_size / 1024 / 1024).toFixed(1) + " MB" : "-"}</div><div class="stat-label">Size</div></div>
        <div class="stat"><div class="stat-value">${escapeHtml(doc.document_type) || "-"}</div><div class="stat-label">Type</div></div>
      </div>
      ${doc.error_message ? `<p class="flag">Error: ${escapeHtml(doc.error_message)}</p>` : ""}
      <div style="margin-top:0.75rem;display:flex;gap:1rem;align-items:center;flex-wrap:wrap">
        <label style="display:flex;align-items:center;gap:0.5rem;font-size:0.85rem;cursor:pointer">
          <span class="toggle">
            <input type="checkbox" id="bates-toggle" ${doc.has_bates_range ? "checked" : ""}
              onchange="toggleBatesRange('${doc.id}', this.checked)">
            <span class="slider"></span>
          </span>
          Has Bates range
        </label>
        ${doc.pipeline_stage === "bates_failed" && doc.has_bates_range ? `<button class="btn btn-sm btn-outline" onclick="if(confirm('Accept the current Bates values as-is?')) apiPost('/api/documents/${doc.id}/accept-bates')">Accept Bates as-is</button>` : ""}
      </div>
    </div>

    ${renderValidationNotes(doc.validation_notes)}

    <div class="card" style="border-left:4px solid #1a1a2e">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:${doc.summary ? "0.5rem" : "0"}">
        <strong style="font-size:0.9rem">Summary</strong>
        ${doc.summary
          ? `<button class="btn btn-sm btn-outline" onclick="if(confirm('Regenerate summary and re-classify this document?')) apiPost('/api/documents/${doc.id}/generate-summary')">Regenerate</button>`
          : `<button class="btn btn-sm" onclick="apiPost('/api/documents/${doc.id}/generate-summary')">Generate summary</button>`}
      </div>
      ${doc.summary
        ? `<div style="font-size:0.85rem;line-height:1.6">${mdToHtml(doc.summary)}</div>`
        : `<div class="text-muted" style="font-size:0.85rem">No summary yet.</div>`}
    </div>

    <h2>Pages</h2>
    <div style="margin-bottom:0.5rem">
      <input id="bates-filter" type="search" placeholder="Filter by Bates number or page (e.g. 000742 or 52)" style="width:100%;max-width:420px;padding:0.4rem 0.6rem;border:1px solid #ccc;border-radius:4px;font-size:0.9rem">
      <span id="filter-count" class="text-muted" style="margin-left:0.75rem;font-size:0.8rem"></span>
    </div>
    <table id="pages-table">
      <thead>
        <tr><th style="width:90px">#</th><th>Bates</th><th>OCR Confidence</th><th>Status</th><th>Text Preview</th><th>Error</th></tr>
      </thead>
      <tbody>${pagesHtml || '<tr><td colspan="6" class="text-muted">No pages yet.</td></tr>'}</tbody>
    </table>

    <script>
      (function() {
        // ── Filter ──────────────────────────────────────
        var filter = document.getElementById('bates-filter');
        var allRows = Array.prototype.slice.call(document.querySelectorAll('tr.page-row'));
        var countEl = document.getElementById('filter-count');
        function applyFilter() {
          var q = (filter.value || '').trim().toLowerCase();
          var shown = 0;
          allRows.forEach(function(row) {
            var bates = (row.dataset.bates || '').toLowerCase();
            var page = row.dataset.page || '';
            var match = !q || bates.indexOf(q) !== -1 || ('p' + page).indexOf(q) === 0 || page === q;
            row.style.display = match ? '' : 'none';
            // Also hide its history row if not matched
            var hr = document.getElementById('history-row-' + page);
            if (hr && !match) hr.style.display = 'none';
            if (match) shown++;
          });
          countEl.textContent = q ? (shown + ' match' + (shown === 1 ? '' : 'es')) : '';
        }
        filter.addEventListener('input', applyFilter);

        // ── Per-row history accordion ───────────────────
        var historyCache = {};
        var fullHistory = null;
        async function loadHistory() {
          if (fullHistory) return fullHistory;
          var resp = await fetch('/api/documents/${doc.id}/bates-history');
          if (!resp.ok) throw new Error('Failed to load Bates history');
          var rows = await resp.json();
          fullHistory = {};
          rows.forEach(function(r) {
            (fullHistory[r.page_number] = fullHistory[r.page_number] || []).push(r);
          });
          return fullHistory;
        }
        var sourceColors = {
          ocr: '#3498db', retry: '#9b59b6',
          bates_extract: '#2ecc71', text_sweep: '#16a085',
          inference: '#e67e22', manual: '#2c3e50',
          forensic: '#8e44ad', dupe_clear: '#c0392b',
          contiguity_clear: '#c0392b', bulk_offset_clear: '#c0392b'
        };
        function renderHistoryFor(pn, entries) {
          if (!entries || entries.length === 0) {
            return '<span class="text-muted">No recorded changes for this page.</span>';
          }
          return '<ol style="margin:0;padding-left:1.25rem">'
            + entries.map(function(e) {
                var from = e.previous_bates_number == null ? '∅' : e.previous_bates_number;
                var to = e.new_bates_number == null ? '∅' : e.new_bates_number;
                var color = sourceColors[e.source] || '#777';
                return '<li style="margin-bottom:0.35rem">'
                  + '<span style="display:inline-block;background:' + color + ';color:white;padding:0.05rem 0.4rem;border-radius:3px;font-size:0.7rem;margin-right:0.5rem">' + e.source + '</span>'
                  + '<code>' + from + '</code> → <code>' + to + '</code>'
                  + (e.model ? ' <span class="text-muted" style="font-size:0.7rem">[' + e.model + ']</span>' : '')
                  + (e.confidence != null ? ' <span class="text-muted" style="font-size:0.7rem">conf=' + (e.confidence * 100).toFixed(0) + '%</span>' : '')
                  + (e.notes ? '<div class="text-muted" style="font-size:0.75rem;margin-top:0.15rem">' + e.notes + '</div>' : '')
                  + '<div class="text-muted" style="font-size:0.7rem"><time data-utc="' + e.created_at + '">' + e.created_at + '</time></div>'
                  + '</li>';
              }).join('')
            + '</ol>';
        }
        document.querySelectorAll('button.history-toggle').forEach(function(btn) {
          btn.addEventListener('click', async function(ev) {
            ev.stopPropagation();
            var pn = btn.dataset.page;
            var row = document.getElementById('history-row-' + pn);
            var content = document.getElementById('history-content-' + pn);
            if (row.style.display === 'none' || row.style.display === '') {
              row.style.display = 'table-row';
              btn.textContent = '▾';
              if (!historyCache[pn]) {
                try {
                  var hist = await loadHistory();
                  content.innerHTML = renderHistoryFor(pn, hist[pn]);
                  historyCache[pn] = true;
                  content.querySelectorAll('time[data-utc]').forEach(function(el) {
                    el.textContent = localTime(el.getAttribute('data-utc'));
                  });
                } catch (e) {
                  content.textContent = 'Error: ' + e.message;
                }
              }
            } else {
              row.style.display = 'none';
              btn.textContent = '▸';
            }
          });
        });

        // Inline Bates editing
        document.querySelectorAll('.bates-editable').forEach(function(el) {
          el.addEventListener('click', function(ev) {
            if (ev.target.closest('.bates-link')) return;
            startBatesEdit(el);
          });
          // Also allow clicking the link text itself
          // with a double-click to enter edit mode
          var link = el.querySelector('.bates-link');
          if (link) {
            link.addEventListener('dblclick', function(ev) {
              ev.preventDefault();
              ev.stopPropagation();
              startBatesEdit(el);
            });
          }
        });

        function startBatesEdit(el) {
          if (el.querySelector('input')) return;
          var docId = el.dataset.doc;
          var pageNum = el.dataset.page;
          var current = el.dataset.current || '';
          var origHtml = el.innerHTML;

          var input = document.createElement('input');
          input.type = 'text';
          input.value = current;
          input.placeholder = 'e.g. D 000416';
          input.style.cssText = 'width:120px;font-family:monospace;font-size:0.8rem;padding:0.15rem 0.3rem';
          el.innerHTML = '';
          el.appendChild(input);
          input.focus();
          input.select();

          function cancel() {
            el.innerHTML = origHtml;
            // Re-bind click handlers
            var link = el.querySelector('.bates-link');
            if (link) {
              link.addEventListener('dblclick', function(ev) {
                ev.preventDefault();
                ev.stopPropagation();
                startBatesEdit(el);
              });
            }
          }

          input.addEventListener('keydown', function(ev) {
            if (ev.key === 'Escape') cancel();
            if (ev.key === 'Enter') save();
          });
          input.addEventListener('blur', function() {
            setTimeout(cancel, 150);
          });

          async function save() {
            var val = input.value.trim();
            if (val === current) { cancel(); return; }
            var label = val || '(clear)';
            if (!confirm('Set Bates for page ' + pageNum + ' to ' + label + '?')) {
              cancel(); return;
            }
            input.disabled = true;
            try {
              var resp = await fetch(
                '/api/documents/' + docId + '/pages/' + pageNum + '/bates',
                {
                  method: 'PUT',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ batesNumber: val || null }),
                }
              );
              if (resp.ok) {
                location.reload();
              } else {
                var err = await resp.text();
                alert('Error: ' + err);
                cancel();
              }
            } catch (e) {
              alert('Error: ' + e.message);
              cancel();
            }
          }
        }
      })();
    </script>

    `;

  return c.html(layout(doc.filename, content));
});

// ── Case Overview (versioned narrative summary) ──────

ui.get("/cases/:id/overview", async (c) => {
  const caseRow = await c.env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(c.req.param("id"))
    .first<CaseRow>();

  if (!caseRow) return c.text("Case not found", 404);

  const versions = await c.env.DB
    .prepare(
      `SELECT * FROM case_overviews
       WHERE case_id = ?
       ORDER BY created_at DESC`
    )
    .bind(caseRow.id)
    .all<{
      id: string;
      content: string;
      source: string;
      model: string | null;
      document_count: number | null;
      notes: string | null;
      created_at: string;
    }>();

  const allVersions = versions.results || [];
  const requestedId = c.req.query("version");
  const selected =
    (requestedId &&
      allVersions.find((v) => v.id === requestedId)) ||
    allVersions[0] ||
    null;

  // Doc count for the "no overview yet" empty state so
  // we can tell the user up-front how much material the
  // summarizer will pull from.
  const docStats = await c.env.DB
    .prepare(
      `SELECT COUNT(*) as total,
              SUM(CASE WHEN summary IS NOT NULL AND summary != '' THEN 1 ELSE 0 END) as summarized,
              SUM(CASE WHEN document_type IS NOT NULL AND document_type != '' THEN 1 ELSE 0 END) as classified
       FROM documents WHERE case_id = ?`
    )
    .bind(caseRow.id)
    .first<{
      total: number;
      summarized: number;
      classified: number;
    }>();

  const bodyHtml = selected
    ? overviewMdToHtml(selected.content)
    : "";

  const versionLabel = (v: {
    source: string;
    created_at: string;
    document_count: number | null;
  }) => {
    const when = new Date(v.created_at + "Z").toLocaleString();
    const sourceLabel =
      v.source === "manual" ? "Manual edit" : "Generated";
    const count =
      v.source === "generated" && v.document_count
        ? ` · ${v.document_count} docs`
        : "";
    return `${when} — ${sourceLabel}${count}`;
  };

  const content = `
    ${caseSubnav(caseRow.id, caseRow.name, "overview")}
    <div class="flex" style="margin-bottom:0.75rem;flex-wrap:wrap">
      <button id="btn-regen" class="btn btn-sm"
        onclick="regenerateOverview()">
        ${allVersions.length === 0 ? "Generate Overview" : "Regenerate from documents"}
      </button>
      ${selected ? `<button class="btn btn-sm btn-outline" onclick="toggleEdit()">Edit manually</button>
        <button class="btn btn-sm btn-outline" onclick="downloadDocx()">Download .doc</button>` : `<button class="btn btn-sm btn-outline" onclick="toggleEdit()">Write manually</button>`}
      ${allVersions.length > 1
        ? `<select style="width:auto;font-size:0.8rem"
            onchange="location.href='/cases/${caseRow.id}/overview?version='+encodeURIComponent(this.value)">
            ${allVersions.map((v) => `<option value="${escapeAttr(v.id)}" ${selected && v.id === selected.id ? "selected" : ""}>${escapeHtml(versionLabel(v))}</option>`).join("")}
          </select>`
        : ""}
      <span id="gen-status" class="text-muted" style="display:none"></span>
    </div>

    ${selected ? "" : `
      <div class="card" style="border-left:4px solid #004085;background:#f0f7ff">
        <div style="font-weight:600;margin-bottom:0.25rem">No overview yet</div>
        <div class="text-muted" style="font-size:0.85rem">
          ${docStats?.total || 0} document${(docStats?.total || 0) === 1 ? "" : "s"} in this case
          — ${docStats?.summarized || 0} already summarized,
          ${docStats?.classified || 0} classified.
          Generation will fill in missing summaries and document types,
          then compose a handover-style case summary.
        </div>
      </div>`}

    <div id="view-mode" class="card" style="${selected ? "" : "display:none"}">
      ${selected ? `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;padding-bottom:0.5rem;border-bottom:1px solid #eee">
          <div style="font-size:0.8rem;color:#666">
            ${escapeHtml(versionLabel(selected))}
          </div>
        </div>
        <div class="overview-body">${bodyHtml}</div>
      ` : ""}
    </div>

    <div id="edit-mode" class="card" style="display:none">
      <div class="form-group">
        <label for="overview-content">Overview (Markdown)</label>
        <textarea id="overview-content" rows="30"
          style="font-family:ui-monospace,Menlo,monospace;font-size:0.85rem;line-height:1.5">${escapeHtml(selected?.content || "")}</textarea>
      </div>
      <div class="flex">
        <button class="btn btn-sm" onclick="saveManual()">Save as new version</button>
        <button class="btn btn-sm btn-outline" onclick="toggleEdit()">Cancel</button>
      </div>
    </div>

    <style>
      .overview-body { font-size: 0.95rem; line-height: 1.65; color: #222; }
      .overview-body h1,
      .overview-body h2,
      .overview-body h3 {
        margin: 1.5rem 0 0.5rem; line-height: 1.3;
      }
      .overview-body h1 { font-size: 1.35rem; }
      .overview-body h2 { font-size: 1.15rem; }
      .overview-body h3 { font-size: 1rem; color: #1a1a2e; }
      .overview-body p { margin: 0 0 0.9rem; }
      .overview-body ul, .overview-body ol { margin: 0 0 0.9rem; padding-left: 1.5rem; }
      .overview-body li { margin-bottom: 0.25rem; }
      .overview-body hr { border: 0; border-top: 1px solid #e0e0e0; margin: 1.5rem 0; }
      .overview-body strong { color: #1a1a2e; }
      .overview-body em { color: #555; }
    </style>

    <script>
      var caseName = '${escapeAttr(caseRow.name)}';
      var caseId = '${caseRow.id}';

      function triggerDownload(blob, ext) {
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = caseName.replace(/[^a-zA-Z0-9]/g, '_') + '_Case_Overview.' + ext;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(a.href);
      }

      async function downloadDocx() {
        var body = document.querySelector('.overview-body');
        if (!body) { alert('No overview content to download'); return; }
        var html = '<!DOCTYPE html>'
          + '<html xmlns:o="urn:schemas-microsoft-com:office:office"'
          + ' xmlns:w="urn:schemas-microsoft-com:office:word"'
          + ' xmlns="http://www.w3.org/TR/REC-html40">'
          + '<head><meta charset="utf-8">'
          + '<style>'
          + 'body { font-family: Calibri, Arial, sans-serif; font-size: 11pt; line-height: 1.5; max-width: 7in; margin: 1in auto; }'
          + 'h1 { font-size: 16pt; } h2 { font-size: 14pt; } h3 { font-size: 12pt; }'
          + 'strong { font-weight: bold; } em { font-style: italic; }'
          + 'ul, ol { margin: 0.5em 0; padding-left: 1.5em; }'
          + 'hr { border: 0; border-top: 1pt solid #ccc; margin: 1em 0; }'
          + '</style></head><body>'
          + body.innerHTML
          + '</body></html>';
        triggerDownload(new Blob([html], { type: 'application/msword' }), 'doc');
      }

      function toggleEdit() {
        var v = document.getElementById('view-mode');
        var e = document.getElementById('edit-mode');
        if (e.style.display === 'none') {
          v.style.display = 'none';
          e.style.display = '';
        } else {
          e.style.display = 'none';
          v.style.display = '${selected ? "" : "none"}';
        }
      }

      async function saveManual() {
        var content = document.getElementById('overview-content').value;
        if (!content.trim()) { alert('Content is empty'); return; }
        var resp = await fetch('/api/cases/${caseRow.id}/overview', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ content: content }),
        });
        if (resp.ok) location.href = '/cases/${caseRow.id}/overview';
        else alert('Error: ' + await resp.text());
      }

      async function regenerateOverview() {
        if (!confirm('Regenerate the case overview from all documents? This will take a few minutes and runs in the background. The current version stays visible until the new one finishes.')) return;
        var btn = document.getElementById('btn-regen');
        var status = document.getElementById('gen-status');
        btn.disabled = true;
        status.style.display = '';
        var resp = await fetch('/api/cases/${caseRow.id}/generate-overview', { method: 'POST' });
        if (!resp.ok) {
          alert('Error: ' + await resp.text());
          btn.disabled = false;
          status.style.display = 'none';
          return;
        }
        pollForNewVersion();
      }

      var initialLatestId = ${JSON.stringify(selected?.id || null)};
      async function pollForNewVersion() {
        try {
          // Check progress
          var progResp = await fetch('/api/cases/${caseRow.id}/overview-progress');
          if (progResp.ok) {
            var prog = await progResp.json();
            var status = document.getElementById('gen-status');
            if (prog.generating) {
              var pct = prog.docsTotal > 0 ? Math.round(prog.docsSummarized / prog.docsTotal * 100) : 0;
              status.textContent = 'Generating: '
                + prog.docsSummarized + '/' + prog.docsTotal + ' docs summarized, '
                + prog.docsClassified + '/' + prog.docsTotal + ' classified'
                + ' (' + pct + '%)';
              status.style.display = '';
            }
          }
          // Check if a new version appeared
          var resp = await fetch('/api/cases/${caseRow.id}/overviews');
          var list = await resp.json();
          if (list.length && list[0].id !== initialLatestId) {
            location.href = '/cases/${caseRow.id}/overview';
            return;
          }
        } catch (e) {}
        setTimeout(pollForNewVersion, 5000);
      }

      // Auto-start polling if generation is already in flight
      // (e.g. user navigated away and came back)
      (async function() {
        try {
          var resp = await fetch('/api/cases/${caseRow.id}/overview-progress');
          if (resp.ok) {
            var prog = await resp.json();
            if (prog.generating) {
              var btn = document.getElementById('btn-regen');
              btn.disabled = true;
              pollForNewVersion();
            }
          }
        } catch(e) {}
      })();
    </script>
  `;

  return c.html(layout(`${caseRow.name} — Overview`, content));
});

// Renderer for overview markdown. The built-in mdToHtml
// doesn't handle headings / hr / ordered lists, which the
// case-summary template uses, so we do a slightly richer
// pass here. Scoped to this page — we don't want to break
// the per-document summary rendering that relies on the
// simpler helper.
function overviewMdToHtml(md: string): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  let inUl = false;
  let inOl = false;
  const closeLists = () => {
    if (inUl) { out.push("</ul>"); inUl = false; }
    if (inOl) { out.push("</ol>"); inOl = false; }
  };
  const inline = (s: string): string => {
    let t = escapeHtml(s);
    t = t.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
    t = t.replace(/\*(.+?)\*/g, "<em>$1</em>");
    t = t.replace(
      /`([^`]+)`/g,
      '<code>$1</code>'
    );
    return t;
  };

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      closeLists();
      i++;
      continue;
    }

    if (/^-{3,}$|^\*{3,}$|^_{3,}$/.test(trimmed)) {
      closeLists();
      out.push("<hr>");
      i++;
      continue;
    }

    const h = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (h) {
      closeLists();
      const level = h[1].length;
      out.push(`<h${level}>${inline(h[2])}</h${level}>`);
      i++;
      continue;
    }

    const ol = trimmed.match(/^(\d+)\.\s+(.+)$/);
    if (ol) {
      if (!inOl) { closeLists(); out.push("<ol>"); inOl = true; }
      out.push(`<li>${inline(ol[2])}</li>`);
      i++;
      continue;
    }

    const ul = trimmed.match(/^[-*]\s+(.+)$/);
    if (ul) {
      if (!inUl) { closeLists(); out.push("<ul>"); inUl = true; }
      out.push(`<li>${inline(ul[1])}</li>`);
      i++;
      continue;
    }

    closeLists();
    // Paragraph: consume consecutive non-blank lines
    const paraLines: string[] = [trimmed];
    i++;
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^#{1,6}\s/.test(lines[i].trim()) &&
      !/^-{3,}$|^\*{3,}$|^_{3,}$/.test(lines[i].trim()) &&
      !/^\d+\.\s/.test(lines[i].trim()) &&
      !/^[-*]\s/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i++;
    }
    out.push(`<p>${inline(paraLines.join(" "))}</p>`);
  }

  closeLists();
  return out.join("\n");
}

// ── Case Search (full-text over page content) ────────

ui.get("/cases/:id/search", async (c) => {
  const caseRow = await c.env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(c.req.param("id"))
    .first<CaseRow>();

  if (!caseRow) return c.text("Case not found", 404);

  // Initial query can come from ?q=... so search links are
  // bookmarkable / shareable.
  const initialQuery = c.req.query("q") || "";

  const content = `
    ${caseSubnav(caseRow.id, caseRow.name, "search")}
    <div class="card" style="padding:0.75rem">
      <form onsubmit="event.preventDefault(); runSearch();" style="display:flex;gap:0.5rem">
        <input id="search-q" type="search" autofocus
          placeholder="Search across all page text…"
          value="${escapeAttr(initialQuery)}"
          style="flex:1;font-size:0.95rem;padding:0.5rem 0.7rem" />
        <button type="submit" class="btn">Search</button>
      </form>
      <div id="search-meta" class="text-muted" style="font-size:0.8rem;margin-top:0.5rem"></div>
    </div>

    <div id="search-results"></div>

    <style>
      .search-hit {
        background: #fff;
        border-radius: 6px;
        border-left: 3px solid #1a1a2e;
        padding: 0.6rem 0.85rem;
        margin-bottom: 0.5rem;
        box-shadow: 0 1px 2px rgba(0,0,0,0.06);
        font-size: 0.85rem;
      }
      .search-hit-head {
        display: flex; flex-wrap: wrap; gap: 0.5rem;
        align-items: baseline; margin-bottom: 0.3rem;
      }
      .search-hit-filename {
        font-weight: 600; color: #1a1a2e;
        text-decoration: none;
      }
      .search-hit-filename:hover { text-decoration: underline; }
      .search-hit-type {
        font-size: 0.7rem; padding: 0.1rem 0.45rem;
        background: #e2e3e5; color: #383d41;
        border-radius: 10px; font-weight: 500;
      }
      .search-hit-bates {
        font-family: ui-monospace, Menlo, monospace;
        font-size: 0.75rem; color: #0066cc;
      }
      .search-hit-page {
        font-size: 0.75rem; color: #777;
      }
      .search-hit-snippet {
        color: #333; line-height: 1.5;
        font-size: 0.85rem;
      }
      .search-hit-snippet mark {
        background: #fff3a0; color: #1a1a2e;
        padding: 0 0.15rem; border-radius: 2px;
      }
    </style>

    <script>
      var CASE_ID = '${caseRow.id}';

      function esc(s) {
        if (s == null) return '';
        var d = document.createElement('div');
        d.textContent = String(s);
        return d.innerHTML;
      }

      async function runSearch() {
        var input = document.getElementById('search-q');
        var q = (input.value || '').trim();
        var meta = document.getElementById('search-meta');
        var results = document.getElementById('search-results');
        if (!q) {
          meta.textContent = '';
          results.innerHTML = '';
          history.replaceState(null, '', '/cases/' + CASE_ID + '/search');
          return;
        }
        history.replaceState(null, '', '/cases/' + CASE_ID + '/search?q=' + encodeURIComponent(q));
        meta.textContent = 'Searching…';
        results.innerHTML = '';
        try {
          var resp = await fetch('/api/cases/' + CASE_ID + '/search?q=' + encodeURIComponent(q));
          if (!resp.ok) {
            meta.textContent = 'Error: ' + await resp.text();
            return;
          }
          var data = await resp.json();
          var hits = data.hits || [];
          meta.textContent = hits.length === 0
            ? 'No matches.'
            : hits.length + ' match' + (hits.length === 1 ? '' : 'es');
          results.innerHTML = hits.map(function(h) {
            var typeHtml = h.documentType
              ? '<span class="search-hit-type">' + esc(h.documentType) + '</span>'
              : '';
            var batesHtml = h.batesNumber
              ? '<span class="search-hit-bates">' + esc(h.batesNumber) + '</span>'
              : '';
            // Match came from the server split into before/match/after;
            // we escape each piece and wrap the match in <mark> so the
            // rest of the page stays safe from HTML injection.
            var snippet =
              esc(h.before) +
              '<mark>' + esc(h.match) + '</mark>' +
              esc(h.after);
            return '<div class="search-hit">'
              + '<div class="search-hit-head">'
              +   '<a class="search-hit-filename" href="/documents/' + esc(h.documentId) + '">' + esc(h.filename) + '</a>'
              +   typeHtml
              +   batesHtml
              +   '<span class="search-hit-page">p. ' + esc(h.pageNumber) + '</span>'
              + '</div>'
              + '<div class="search-hit-snippet">' + snippet + '</div>'
              + '</div>';
          }).join('');
        } catch (e) {
          meta.textContent = 'Error: ' + e.message;
        }
      }

      // Run on load if ?q= was in the URL
      (function() {
        var initial = '${escapeAttr(initialQuery)}';
        if (initial) runSearch();
      })();
    </script>
  `;

  return c.html(
    layout(`Search — ${caseRow.name}`, content)
  );
});

// ── Case Timeline (aggregate evidence table) ─────────

ui.get("/cases/:id/timeline", async (c) => {
  const caseRow = await c.env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(c.req.param("id"))
    .first<CaseRow>();

  if (!caseRow) return c.text("Case not found", 404);

  // Get all versions for this case
  const versions = await c.env.DB
    .prepare(
      `SELECT version,
              COUNT(*) FILTER (WHERE is_merged = 1) as merged_cnt,
              COUNT(*) FILTER (WHERE is_merged = 0) as raw_cnt,
              MIN(event_date) as first_date,
              MAX(event_date) as last_date
       FROM case_timeline
       WHERE case_id = ?
       GROUP BY version
       ORDER BY version DESC`
    )
    .bind(caseRow.id)
    .all<{
      version: string;
      merged_cnt: number;
      raw_cnt: number;
      first_date: string | null;
      last_date: string | null;
    }>();

  const allVersions = versions.results || [];
  const selectedVersion =
    c.req.query("version") ||
    (allVersions.length > 0 ? allVersions[0].version : "");

  // Show merged events if available, fall back to raw
  const hasMerged = await c.env.DB
    .prepare(
      `SELECT COUNT(*) as cnt FROM case_timeline
       WHERE case_id = ? AND version = ?
         AND is_merged = 1`
    )
    .bind(caseRow.id, selectedVersion)
    .first<{ cnt: number }>();
  const mergedFilter =
    (hasMerged?.cnt || 0) > 0
      ? "AND is_merged = 1"
      : "";

  const entries = await c.env.DB
    .prepare(
      `SELECT * FROM case_timeline
       WHERE case_id = ? AND version = ?
         ${mergedFilter}
       ORDER BY
         CASE WHEN event_date IS NULL OR event_date = '' THEN 1 ELSE 0 END,
         event_date, event_time`
    )
    .bind(caseRow.id, selectedVersion)
    .all<{
      id: string;
      event_date: string | null;
      event_time: string | null;
      event_location: string | null;
      summary: string;
      notes: string | null;
      individuals: string | null;
      document_type: string | null;
      bates_references: string | null;
    }>();

  const allEntries = entries.results || [];

  let rowsHtml = "";
  for (const e of allEntries) {
    rowsHtml += `
      <tr>
        <td class="tl-td-date">${e.event_date ? formatDate(e.event_date) : '<span class="text-muted">undated</span>'}</td>
        <td class="tl-td-time">${escapeHtml(e.event_time) || ""}</td>
        <td class="tl-td-event"><strong>${escapeHtml(e.summary)}</strong></td>
        <td class="tl-td-notes">${escapeHtml(e.notes) || ""}</td>
        <td class="tl-td-people">${escapeHtml(e.individuals) || ""}</td>
        <td class="tl-td-doctype">${e.document_type ? `<span class="badge badge-pending">${escapeHtml(e.document_type)}</span>` : ""}</td>
        <td class="tl-td-bates">${e.bates_references ? batesLinkedList(e.bates_references, caseRow.id) : ""}</td>
      </tr>`;
  }

  let csvRows =
    "Date,Time,Event,Notes,Individuals,Document Type,Bates Number\n";
  for (const e of allEntries) {
    csvRows +=
      [
        e.event_date || "",
        e.event_time || "",
        csvEscape(e.summary),
        csvEscape(e.notes || ""),
        csvEscape(e.individuals || ""),
        e.document_type || "",
        e.bates_references || "",
      ].join(",") + "\n";
  }

  const content = `
    ${caseSubnav(caseRow.id, caseRow.name, "timeline")}
    <div class="flex" style="margin-bottom:0.75rem;flex-wrap:wrap">
      <button id="btn-tl-gen" class="btn btn-sm" onclick="generateTimeline()">${allEntries.length > 0 ? "Regenerate Evidence Timeline" : "Generate Evidence Timeline"}</button>
      ${allEntries.length > 0 ? `<button class="btn btn-sm btn-outline" onclick="downloadCsv()">Export CSV</button>` : ""}
      ${allVersions.length > 1 ? `<select style="width:auto;font-size:0.8rem" onchange="location.href='/cases/${caseRow.id}/timeline?version='+encodeURIComponent(this.value)">
        ${allVersions.map((v) => {
          const cnt = v.merged_cnt > 0 ? v.merged_cnt : v.raw_cnt;
          return `<option value="${escapeAttr(v.version)}" ${v.version === selectedVersion ? "selected" : ""}>${new Date(v.version).toLocaleString()} (${cnt} entries)</option>`;
        }).join("")}
      </select>` : ""}
      <span id="tl-progress" class="text-muted" style="display:none"></span>
    </div>

    ${allEntries.length === 0
      ? `<div class="card" style="text-align:center;padding:3rem">
          <p class="text-muted">No timeline generated yet.</p>
          <p class="text-muted">Click "Generate Evidence Timeline" to aggregate events into a case-level timeline.</p>
        </div>`
      : `<p class="text-muted">${allEntries.length} timeline entries</p>

    <div style="margin-bottom:0.75rem">
      <input type="text" id="tl-table-search" placeholder="Filter timeline..." style="max-width:300px" />
    </div>

    <div style="overflow-x:auto">
      <table id="timeline-table">
        <thead>
          <tr>
            <th data-col="0" style="cursor:pointer">Date</th>
            <th data-col="1" style="cursor:pointer">Time</th>
            <th>Event</th>
            <th>Notes</th>
            <th data-col="4" style="cursor:pointer">Individuals</th>
            <th data-col="5" style="cursor:pointer">Document Type</th>
            <th>Bates</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
    </div>`}

    <script>
    (function() {
      var CASE_ID = '${caseRow.id}';
      var currentVersion = ${JSON.stringify(selectedVersion)};

      async function generateTimeline() {
        if (!confirm('Generate/regenerate the evidence timeline?')) return;
        var btn = document.getElementById('btn-tl-gen');
        btn.disabled = true;
        var resp = await fetch('/api/cases/' + CASE_ID + '/generate-timeline', { method: 'POST' });
        if (!resp.ok) {
          alert('Error: ' + await resp.text());
          btn.disabled = false;
          return;
        }
        pollTimelineProgress();
      }
      window.generateTimeline = generateTimeline;

      async function pollTimelineProgress() {
        var el = document.getElementById('tl-progress');
        try {
          var resp = await fetch('/api/cases/' + CASE_ID + '/timeline-progress');
          if (resp.ok) {
            var p = await resp.json();
            if (p.generating) {
              var pct = p.docsTotal > 0 ? Math.round(p.docsProcessed / p.docsTotal * 100) : 0;
              el.textContent = 'Generating: ' + p.docsProcessed + '/' + p.docsTotal + ' docs processed, '
                + p.eventsGenerated + ' events so far (' + pct + '%)';
              el.style.display = '';
              setTimeout(pollTimelineProgress, 5000);
              return;
            }
            // Generation done — check for new version
            if (p.latestVersion && p.latestVersion !== currentVersion) {
              location.href = '/cases/' + CASE_ID + '/timeline?version=' + encodeURIComponent(p.latestVersion);
              return;
            }
          }
        } catch (e) {}
        // Fallback: check once more in 5s
        setTimeout(function() {
          fetch('/api/cases/' + CASE_ID + '/timeline-progress')
            .then(function(r) { return r.json(); })
            .then(function(p) {
              if (p.latestVersion && p.latestVersion !== currentVersion) {
                location.href = '/cases/' + CASE_ID + '/timeline?version=' + encodeURIComponent(p.latestVersion);
              } else {
                el.style.display = 'none';
                var btn = document.getElementById('btn-tl-gen');
                if (btn) btn.disabled = false;
              }
            })
            .catch(function() {});
        }, 5000);
      }

      // Auto-detect in-flight generation on page load
      fetch('/api/cases/' + CASE_ID + '/timeline-progress')
        .then(function(r) { return r.json(); })
        .then(function(p) {
          if (p.generating) {
            var btn = document.getElementById('btn-tl-gen');
            if (btn) btn.disabled = true;
            pollTimelineProgress();
          }
        })
        .catch(function() {});

      var search = document.getElementById('tl-table-search');
      var rows = document.querySelectorAll('#timeline-table tbody tr');
      if (search) {
        search.addEventListener('input', function() {
          var q = this.value.toLowerCase();
          rows.forEach(function(row) {
            row.style.display = row.textContent.toLowerCase().indexOf(q) === -1 ? 'none' : '';
          });
        });
      }

      var table = document.getElementById('timeline-table');
      if (table) {
        table.querySelectorAll('th[data-col]').forEach(function(th) {
          th.addEventListener('click', function() {
            var col = parseInt(this.getAttribute('data-col'));
            var tbody = table.querySelector('tbody');
            var trs = Array.from(tbody.querySelectorAll('tr'));
            var asc = this.getAttribute('data-sort') !== 'asc';
            table.querySelectorAll('th').forEach(function(h) { h.removeAttribute('data-sort'); });
            this.setAttribute('data-sort', asc ? 'asc' : 'desc');
            trs.sort(function(a, b) {
              var at = (a.children[col] || {}).textContent || '';
              var bt = (b.children[col] || {}).textContent || '';
              return asc ? at.localeCompare(bt) : bt.localeCompare(at);
            });
            trs.forEach(function(tr) { tbody.appendChild(tr); });
          });
        });
      }

      window.downloadCsv = function() {
        var csv = ${JSON.stringify(csvRows)};
        var blob = new Blob([csv], { type: 'text/csv' });
        var a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = '${escapeHtml(caseRow.name).replace(/'/g, "\\'")}_timeline.csv';
        a.click();
      };
    })();
    </script>`;

  return c.html(layout(`Evidence Timeline - ${caseRow.name}`, content));
});

// ── Individuals Index ────────────────────────────────
// Built on-the-fly from timeline event data — no extra
// LLM call or table. Parses the `individuals` column,
// aggregates per person, and renders a filterable list.

ui.get("/cases/:id/individuals", async (c) => {
  const caseRow = await c.env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(c.req.param("id"))
    .first<CaseRow>();

  if (!caseRow) return c.text("Case not found", 404);

  // Use the latest timeline version
  const latestVersion = await c.env.DB
    .prepare(
      `SELECT version FROM case_timeline
       WHERE case_id = ?
       ORDER BY version DESC LIMIT 1`
    )
    .bind(caseRow.id)
    .first<{ version: string }>();

  if (!latestVersion) {
    const content = `
      ${caseSubnav(caseRow.id, caseRow.name, "individuals")}
      <div class="card" style="text-align:center;padding:3rem">
        <p class="text-muted">No timeline generated yet.</p>
        <p class="text-muted">Generate an Evidence Timeline first — the individuals index is built from timeline data.</p>
      </div>`;
    return c.html(
      layout(`Individuals — ${caseRow.name}`, content)
    );
  }

  // Prefer merged events; fall back to raw
  const hasMergedInd = await c.env.DB
    .prepare(
      `SELECT COUNT(*) as cnt FROM case_timeline
       WHERE case_id = ? AND version = ?
         AND is_merged = 1`
    )
    .bind(caseRow.id, latestVersion.version)
    .first<{ cnt: number }>();
  const mergedFilterInd =
    (hasMergedInd?.cnt || 0) > 0
      ? "AND is_merged = 1"
      : "";

  const events = await c.env.DB
    .prepare(
      `SELECT individuals, summary, event_date,
              bates_references, document_type
       FROM case_timeline
       WHERE case_id = ? AND version = ?
         ${mergedFilterInd}
         AND individuals IS NOT NULL
         AND individuals != ''`
    )
    .bind(caseRow.id, latestVersion.version)
    .all<{
      individuals: string;
      summary: string;
      event_date: string | null;
      bates_references: string | null;
      document_type: string | null;
    }>();

  // Load cached dedup groups (if any)
  const dedupKey = `individual_dedup_${caseRow.id}_${latestVersion.version}`;
  const dedupRow = await c.env.DB
    .prepare(
      "SELECT value FROM settings WHERE key = ?"
    )
    .bind(dedupKey)
    .first<{ value: string }>();

  let aliasMap = new Map<string, string>(); // alias → canonical
  if (dedupRow) {
    try {
      const groups = JSON.parse(dedupRow.value) as Array<{
        canonical: string;
        aliases: string[];
      }>;
      for (const g of groups) {
        for (const alias of g.aliases) {
          aliasMap.set(alias.toLowerCase(), g.canonical);
        }
        // Map canonical to itself (for consistent lookup)
        aliasMap.set(
          g.canonical.toLowerCase(),
          g.canonical
        );
      }
    } catch {}
  }
  const hasDedup = aliasMap.size > 0;

  // Parse + aggregate
  interface PersonEntry {
    name: string;
    role: string | null;
    mentions: number;
    events: Array<{
      date: string | null;
      summary: string;
      bates: string | null;
    }>;
    batesSet: Set<string>;
  }

  const people = new Map<string, PersonEntry>();

  for (const ev of events.results || []) {
    const parts = ev.individuals
      .split(";")
      .map((s: string) => s.trim())
      .filter((s: string) => s.length > 0);

    for (const raw of parts) {
      // Parse "Dr. M. Sullivan (ordering)" → name + role
      const roleMatch = raw.match(
        /^(.+?)\s*\(([^)]+)\)\s*$/
      );
      const name = roleMatch
        ? roleMatch[1].trim()
        : raw.trim();
      const role = roleMatch
        ? roleMatch[2].trim()
        : null;

      if (!name || name === "?") continue;

      // Filter non-names: bare titles, abbreviations,
      // single-word entries without name patterns
      const NOISE = new Set([
        "rn", "md", "do", "pa", "lpn", "np",
        "co", "sgt", "lt", "cpt", "dss", "orc",
        "superintendent", "officer", "nurse",
        "doctor", "staff", "unknown", "n/a",
        "patient", "inmate", "provider",
        "sergeant", "physician", "captain",
        "security supervisor",
        "committee chairperson", "dss/designee",
      ]);
      const lower = name.toLowerCase().trim();
      if (NOISE.has(lower)) continue;
      // Skip entries <4 chars unless they have a period
      // (initials like "S. Pyke")
      if (lower.length < 4 && !lower.includes("."))
        continue;
      // Skip single-word entries that aren't name-like
      // (proper names have >3 chars; abbreviations like
      // "CWEN", "RJRN", "JCMC" aren't names)
      const words = name.trim().split(/\s+/);
      if (words.length === 1) {
        const w = words[0];
        // Keep if it looks like "Lastname" (>3 chars,
        // starts with uppercase, rest has lowercase)
        if (
          w.length < 4 ||
          w === w.toUpperCase() ||
          !/[a-z]/.test(w)
        ) {
          continue;
        }
      }

      // Normalize key: use dedup canonical if available,
      // otherwise lowercase for grouping
      const canonicalName =
        aliasMap.get(name.toLowerCase()) || name;
      const key = canonicalName
        .toLowerCase()
        .replace(/\s+/g, " ");

      let entry = people.get(key);
      if (!entry) {
        entry = {
          name: canonicalName,
          role,
          mentions: 0,
          events: [],
          batesSet: new Set(),
        };
        people.set(key, entry);
      }

      entry.mentions++;
      // Keep the most specific role we've seen
      if (role && !entry.role) entry.role = role;

      entry.events.push({
        date: ev.event_date,
        summary: ev.summary,
        bates: ev.bates_references,
      });

      if (ev.bates_references) {
        for (const b of ev.bates_references
          .split(";")
          .map((s: string) => s.trim())) {
          if (b) entry.batesSet.add(b);
        }
      }
    }
  }

  // Sort by mention count descending
  const sorted = Array.from(people.values()).sort(
    (a, b) => b.mentions - a.mentions
  );

  let rowsHtml = "";
  for (const p of sorted) {
    // Key mentions: first 5 unique events
    const seen = new Set<string>();
    const keyMentions: string[] = [];
    for (const ev of p.events) {
      const key = ev.summary;
      if (seen.has(key)) continue;
      seen.add(key);
      keyMentions.push(
        `${ev.date ? formatDate(ev.date) + " — " : ""}${escapeHtml(ev.summary)}`
      );
      if (keyMentions.length >= 5) break;
    }

    const batesArr = Array.from(p.batesSet);
    const batesShown =
      batesArr.length <= 6
        ? batesArr.join("; ")
        : batesArr.slice(0, 6).join("; ") +
          ` (+${batesArr.length - 6} more)`;

    rowsHtml += `
      <div class="individual-card" data-name="${escapeAttr(p.name.toLowerCase())}">
        <div class="individual-head">
          <strong class="individual-name">${escapeHtml(p.name)}</strong>
          ${p.role ? `<span class="badge badge-pending" style="font-size:0.7rem;margin-left:0.4rem">${escapeHtml(p.role)}</span>` : ""}
          <span class="text-muted" style="margin-left:auto;font-size:0.8rem">${p.mentions} mention${p.mentions !== 1 ? "s" : ""}</span>
        </div>
        <div class="individual-mentions">
          ${keyMentions.map((m) => `<div>${m}</div>`).join("")}
        </div>
        ${batesShown ? `<div class="individual-bates">${batesLinked(batesShown, caseRow.id)}</div>` : ""}
      </div>`;
  }

  const content = `
    ${caseSubnav(caseRow.id, caseRow.name, "individuals")}
    <div class="flex" style="margin-bottom:0.75rem;flex-wrap:wrap;gap:0.5rem">
      <span class="text-muted">${sorted.length} individuals from ${(events.results || []).length} timeline events</span>
      ${hasDedup
        ? `<span class="badge badge-ok" style="font-size:0.75rem">Names deduplicated</span>`
        : ""}
    </div>
    <div style="margin-bottom:0.75rem">
      <input id="ind-filter" type="search" placeholder="Filter by name…"
        style="width:100%;max-width:400px;font-size:0.9rem;padding:0.4rem 0.6rem" />
    </div>

    <div id="individuals-list">
      ${rowsHtml || '<p class="text-muted">No named individuals found in the timeline.</p>'}
    </div>

    <style>
      .individual-card {
        background: #fff;
        border-radius: 6px;
        border-left: 3px solid #1a1a2e;
        padding: 0.65rem 0.85rem;
        margin-bottom: 0.5rem;
        box-shadow: 0 1px 2px rgba(0,0,0,0.06);
      }
      .individual-head {
        display: flex; align-items: baseline;
        gap: 0.3rem; margin-bottom: 0.3rem;
      }
      .individual-name { font-size: 0.95rem; color: #1a1a2e; }
      .individual-mentions {
        font-size: 0.82rem; color: #444;
        line-height: 1.5; margin-bottom: 0.3rem;
      }
      .individual-mentions > div {
        padding: 0.1rem 0;
        border-bottom: 1px solid #f5f5f5;
      }
      .individual-mentions > div:last-child { border-bottom: none; }
      .individual-bates {
        font-size: 0.75rem; color: #0066cc;
        font-family: ui-monospace, Menlo, monospace;
      }
    </style>

    <script>
      (function() {
        var filter = document.getElementById('ind-filter');
        var cards = document.querySelectorAll('.individual-card');
        filter.addEventListener('input', function() {
          var q = this.value.toLowerCase();
          cards.forEach(function(card) {
            card.style.display =
              card.getAttribute('data-name').indexOf(q) !== -1 ? '' : 'none';
          });
        });
      })();

    </script>
  `;

  return c.html(
    layout(`Individuals — ${caseRow.name}`, content)
  );
});

// ── Case Config ──────────────────────────────────────

ui.get("/cases/:id/config", async (c) => {
  const caseRow = await c.env.DB
    .prepare("SELECT * FROM cases WHERE id = ?")
    .bind(c.req.param("id"))
    .first<CaseRow>();

  if (!caseRow) return c.text("Case not found", 404);

  const content = `
    ${caseSubnav(caseRow.id, caseRow.name, "config")}

    <div class="card">
      <h2 style="margin-top:0">Case details</h2>
      <form onsubmit="event.preventDefault(); saveCase();">
        <div class="form-group">
          <label for="case-name">Name</label>
          <input id="case-name" value="${escapeAttr(caseRow.name)}" required />
        </div>
        <div class="form-group">
          <label for="case-desc">Description</label>
          <textarea id="case-desc" rows="3" style="font-size:0.85rem">${escapeHtml(caseRow.description)}</textarea>
        </div>
        <button type="submit" class="btn btn-sm">Save</button>
      </form>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Google Drive</h2>
      <p class="text-muted" style="font-size:0.85rem">
        Folder: <code>${escapeHtml(caseRow.google_drive_folder_id)}</code>
      </p>
      <div class="flex" style="gap:0.5rem">
        <button class="btn btn-sm" onclick="apiPost('/api/cases/${caseRow.id}/sync')">Sync Drive</button>
        <button class="btn btn-sm btn-outline" onclick="apiPost('/api/cases/${caseRow.id}/sync?force=true')">Force Re-sync</button>
      </div>
    </div>

    <div class="card" style="border-left:4px solid #c0392b">
      <h2 style="margin-top:0;color:#c0392b">Danger zone</h2>
      <p class="text-muted" style="font-size:0.85rem">
        <strong>Reprocess</strong> re-runs the full pipeline (OCR, Bates extraction, validation) on every document.
        Existing page text, Bates numbers, and timeline entries are wiped and regenerated from scratch.
      </p>
      <button class="btn btn-sm btn-danger" id="reprocess-all-btn" onclick="reprocessAll()" style="margin-bottom:1rem">Reprocess all documents</button>
      <p class="text-muted" style="font-size:0.85rem">
        <strong>Delete</strong> removes all documents, pages, Bates data, timeline entries, and overviews.
        Source files in Google Drive are not affected.
      </p>
      <button class="btn btn-sm btn-danger" onclick="deleteCase()">Delete this case</button>
    </div>

    <script>
      async function saveCase() {
        var name = document.getElementById('case-name').value.trim();
        var desc = document.getElementById('case-desc').value.trim();
        if (!name) { alert('Name is required'); return; }
        var resp = await fetch('/api/cases/${caseRow.id}', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name, description: desc || undefined }),
        });
        if (resp.ok) location.reload();
        else alert('Error: ' + await resp.text());
      }
      async function reprocessAll() {
        if (!confirm('Reprocess ALL documents in this case? This wipes all page data and re-runs OCR from scratch.')) return;
        var btn = document.getElementById('reprocess-all-btn');
        btn.disabled = true;
        btn.textContent = 'Reprocessing…';
        var resp = await fetch('/api/cases/${caseRow.id}/reprocess-all', { method: 'POST' });
        if (resp.ok) {
          var data = await resp.json();
          btn.textContent = data.queued + ' documents queued';
          setTimeout(function() { window.location.href = '/queue'; }, 1000);
        } else {
          alert('Error: ' + await resp.text());
          btn.disabled = false;
          btn.textContent = 'Reprocess all documents';
        }
      }
      async function deleteCase() {
        if (!confirm('Delete "${escapeHtml(caseRow.name)}" and ALL its data? This cannot be undone.')) return;
        if (!confirm('Are you absolutely sure?')) return;
        var resp = await fetch('/api/cases/${caseRow.id}', { method: 'DELETE' });
        if (resp.ok) window.location.href = '/';
        else alert('Error: ' + await resp.text());
      }
    </script>
  `;

  return c.html(
    layout(`Config — ${caseRow.name}`, content)
  );
});

// ── Queue (combined Jobs + Logs) ─────────────────────

// Redirects for old URLs
ui.get("/jobs", (c) => c.redirect("/queue"));
ui.get("/logs", (c) => {
  const qs = c.req.url.includes("?")
    ? "?" + c.req.url.split("?")[1]
    : "";
  return c.redirect(`/queue${qs}`);
});

ui.get("/queue", async (c) => {
  // Summary counts by type and status
  const summary = await c.env.DB
    .prepare(
      `SELECT
         CASE
           WHEN payload LIKE '%"type":"sync"%' THEN 'sync'
           WHEN payload LIKE '%"type":"document"%' THEN 'document'
           WHEN payload LIKE '%"type":"ocr"%' THEN 'ocr'
           WHEN payload LIKE '%"type":"timeline"%' THEN 'timeline'
           WHEN payload LIKE '%"type":"notification"%' THEN 'notification'
           WHEN payload LIKE '%"type":"bates_extract"%' THEN 'bates_extract'
           WHEN payload LIKE '%"type":"bates_retry"%' THEN 'bates_retry'
           WHEN payload LIKE '%"type":"doc_bates_validate"%' THEN 'doc_bates_validate'
           WHEN payload LIKE '%"type":"case_bates_validate"%' THEN 'case_bates_validate'
           WHEN payload LIKE '%"type":"summary"%' THEN 'summary'
           WHEN payload LIKE '%"type":"case_timeline"%' THEN 'case_timeline'
           WHEN payload LIKE '%"type":"dedup_individuals"%' THEN 'dedup_individuals'
           WHEN payload LIKE '%"type":"case_overview"%' THEN 'case_overview'
           WHEN payload LIKE '%"type":"classify_document"%' THEN 'classify_document'
           ELSE queue
         END as job_type,
         status,
         COUNT(*) as cnt
       FROM job_queue
       GROUP BY job_type, status
       ORDER BY job_type, status`
    )
    .all<{ job_type: string; status: string; cnt: number }>();

  // Build summary table: rows = job types, cols = statuses
  const types = new Map<string, Record<string, number>>();
  for (const row of summary.results || []) {
    if (!types.has(row.job_type)) {
      types.set(row.job_type, {
        pending: 0, processing: 0, completed: 0, failed: 0,
      });
    }
    const t = types.get(row.job_type)!;
    t[row.status] = (t[row.status] || 0) + row.cnt;
  }

  let summaryHtml = "";
  let totalPending = 0;
  let totalProcessing = 0;
  let totalCompleted = 0;
  let totalFailed = 0;
  for (const [type, counts] of types) {
    const total =
      counts.pending + counts.processing +
      counts.completed + counts.failed;
    const pct = total > 0
      ? Math.round(counts.completed / total * 100) : 0;
    totalPending += counts.pending;
    totalProcessing += counts.processing;
    totalCompleted += counts.completed;
    totalFailed += counts.failed;
    summaryHtml += `
      <tr>
        <td><strong>${escapeHtml(type)}</strong></td>
        <td>${counts.processing > 0 ? `<span class="badge badge-processing">${counts.processing} active</span>` : "-"}</td>
        <td>${counts.pending > 0 ? counts.pending.toLocaleString() : "-"}</td>
        <td>${counts.completed > 0 ? counts.completed.toLocaleString() : "-"}</td>
        <td>${counts.failed > 0 ? `<span class="flag">${counts.failed}</span>` : "-"}</td>
        <td>
          <div style="display:flex;align-items:center;gap:0.5rem">
            <div style="background:#e2e3e5;border-radius:3px;height:6px;width:80px">
              <div style="background:#155724;border-radius:3px;height:6px;width:${pct}%"></div>
            </div>
            <span class="text-muted" style="font-size:0.8rem">${pct}%</span>
          </div>
        </td>
      </tr>`;
  }

  const grandTotal = totalPending + totalProcessing + totalCompleted + totalFailed;
  const grandPct = grandTotal > 0 ? Math.round(totalCompleted / grandTotal * 100) : 0;
  summaryHtml += `
    <tr style="font-weight:600;border-top:2px solid #ccc">
      <td>Total</td>
      <td>${totalProcessing > 0 ? `<span class="badge badge-processing">${totalProcessing} active</span>` : "-"}</td>
      <td>${totalPending.toLocaleString()}</td>
      <td>${totalCompleted.toLocaleString()}</td>
      <td>${totalFailed > 0 ? `<span class="flag">${totalFailed}</span>` : "-"}</td>
      <td>
        <div style="display:flex;align-items:center;gap:0.5rem">
          <div style="background:#e2e3e5;border-radius:3px;height:6px;width:80px">
            <div style="background:#155724;border-radius:3px;height:6px;width:${grandPct}%"></div>
          </div>
          <span class="text-muted" style="font-size:0.8rem">${grandPct}%</span>
        </div>
      </td>
    </tr>`;

  // Active + failed jobs (the interesting ones)
  const activeJobs = await c.env.DB
    .prepare(
      `SELECT id, queue, payload, status, attempts,
              max_retries, last_error, updated_at
       FROM job_queue
       WHERE status IN ('processing', 'failed')
       ORDER BY
         CASE status WHEN 'processing' THEN 0 ELSE 1 END,
         updated_at DESC
       LIMIT 50`
    )
    .all<{
      id: string;
      queue: string;
      payload: string;
      status: string;
      attempts: number;
      max_retries: number;
      last_error: string | null;
      updated_at: string;
    }>();

  let activeHtml = "";
  for (const job of activeJobs.results || []) {
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(job.payload); } catch { /* */ }
    const jobType = String(parsed.type || job.queue);
    const detail = parsed.documentId
      ? String(parsed.documentId).slice(0, 14)
      : parsed.caseId
        ? String(parsed.caseId).slice(0, 14)
        : "";
    const pages = parsed.startPage && parsed.endPage
      ? `pp ${parsed.startPage}-${parsed.endPage}`
      : "";
    activeHtml += `
      <tr>
        <td>${statusBadge(job.status)}</td>
        <td><strong>${escapeHtml(jobType)}</strong></td>
        <td class="text-muted"><code>${escapeHtml(detail)}</code> ${escapeHtml(pages)}</td>
        <td>${job.attempts}/${job.max_retries}</td>
        <td class="text-muted"><time data-utc="${escapeHtml(job.updated_at)}">${escapeHtml(job.updated_at)}</time></td>
        <td>${job.last_error ? `<details style="margin:0"><summary style="font-size:0.75rem;color:#c0392b;cursor:pointer">error</summary><pre style="font-size:0.7rem;color:#666;white-space:pre-wrap;max-height:100px;overflow:auto;margin:0.25rem 0 0">${escapeHtml(job.last_error)}</pre></details>` : ""}</td>
      </tr>`;
  }

  const isActive = totalProcessing > 0 || totalPending > 0;

  // ── Logs (right column) ──────────────────────────
  const level = c.req.query("level") || "all";
  const logPage = Math.max(
    1,
    parseInt(c.req.query("page") || "1", 10)
  );
  const perPage = 30;
  const logOffset = (logPage - 1) * perPage;
  const whereClause =
    level === "all" ? "" : `WHERE level = '${level}'`;

  const countResult = await c.env.DB
    .prepare(
      `SELECT COUNT(*) as cnt FROM app_log ${whereClause}`
    )
    .first<{ cnt: number }>();
  const totalRows = countResult?.cnt || 0;
  const totalPages = Math.ceil(totalRows / perPage);

  const logs = await c.env.DB
    .prepare(
      `SELECT * FROM app_log
       ${whereClause}
       ORDER BY id DESC
       LIMIT ? OFFSET ?`
    )
    .bind(perPage, logOffset)
    .all<{
      id: number;
      level: string;
      source: string;
      message: string;
      detail: string | null;
      created_at: string;
    }>();

  let logsHtml = "";
  for (const entry of logs.results || []) {
    const levelCls =
      entry.level === "error"
        ? "badge-err"
        : entry.level === "warn"
          ? "badge-warn"
          : "badge-ok";
    logsHtml += `
      <tr>
        <td class="text-muted" style="white-space:nowrap;font-size:0.75rem"><time data-utc="${escapeHtml(entry.created_at)}">${escapeHtml(entry.created_at)}</time></td>
        <td><span class="badge ${levelCls}" style="font-size:0.65rem">${entry.level}</span></td>
        <td style="font-size:0.8rem">${escapeHtml(entry.message)}</td>
      </tr>`;
  }

  const filterBtn = (label: string, value: string) => {
    const active = level === value;
    return `<a href="/queue?level=${value}" class="btn btn-sm ${active ? "" : "btn-outline"}" style="min-width:auto;font-size:0.75rem;padding:0.15rem 0.5rem">${label}</a>`;
  };

  let paginationHtml = "";
  if (totalPages > 1) {
    const parts: string[] = [];
    if (logPage > 1) parts.push(`<a href="/queue?level=${level}&page=${logPage - 1}" class="btn btn-sm btn-outline" style="font-size:0.75rem">&laquo;</a>`);
    parts.push(`<span class="text-muted" style="font-size:0.75rem">${logPage}/${totalPages}</span>`);
    if (logPage < totalPages) parts.push(`<a href="/queue?level=${level}&page=${logPage + 1}" class="btn btn-sm btn-outline" style="font-size:0.75rem">&raquo;</a>`);
    paginationHtml = `<div class="flex" style="justify-content:center;margin-top:0.5rem;gap:0.3rem">${parts.join("")}</div>`;
  }

  const logsContent = `
    <div class="flex-between" style="margin-bottom:0.5rem">
      <strong style="font-size:0.9rem">Logs</strong>
      <div class="flex" style="gap:0.25rem">
        ${filterBtn("All", "all")}
        ${filterBtn("Warn", "warn")}
        ${filterBtn("Error", "error")}
      </div>
    </div>
    <div style="max-height:70vh;overflow:auto">
      <table style="font-size:0.8rem">
        <tbody>
          ${logsHtml || '<tr><td class="text-muted">No logs.</td></tr>'}
        </tbody>
      </table>
    </div>
    ${paginationHtml}`;

  const content = `
    <div class="flex-between" style="margin-bottom:1rem">
      <h1 style="margin:0">Queue</h1>
      ${isActive ? '<span class="badge badge-processing">Active</span>' : '<span class="badge badge-ok">Idle</span>'}
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:1.5rem;align-items:start">
    <div>

    <table>
      <thead>
        <tr>
          <th>Job Type</th>
          <th>Active</th>
          <th>Pending</th>
          <th>Completed</th>
          <th>Failed</th>
          <th>Progress</th>
        </tr>
      </thead>
      <tbody>${summaryHtml}</tbody>
    </table>

    ${activeHtml ? `
      <h2>Active &amp; Failed Jobs</h2>
      <table>
        <thead>
          <tr><th>Status</th><th>Type</th><th>Target</th><th>Attempts</th><th>Updated</th><th>Error</th></tr>
        </thead>
        <tbody>${activeHtml}</tbody>
      </table>
    ` : ""}

    </div><!-- end jobs col -->
    <div><!-- logs col -->

    ${logsContent}

    </div><!-- end logs col -->
    </div><!-- end queue-grid -->

    <script>
      function toggleMeta(row) {
        var meta = row.nextElementSibling;
        if (meta && meta.classList.contains('meta-row')) {
          meta.style.display = meta.style.display === 'none' ? '' : 'none';
        }
      }
      // Auto-refresh: 3s when jobs active, 10s when idle
      // (keeps logs flowing either way)
      setTimeout(function() { location.reload(); }, ${isActive ? 3000 : 10000});
    </script>`;

  return c.html(layout("Queue", content));
});

// ── Settings ──────────────────────────────────────────

ui.get("/settings", async (c) => {
  const settings = await c.env.DB
    .prepare("SELECT key, value FROM settings")
    .all<{ key: string; value: string }>();

  const settingsMap: Record<string, string> = {};
  for (const row of settings.results || []) {
    settingsMap[row.key] = row.value;
  }

  const hasToken = !!settingsMap["google_refresh_token"];
  const redirectUri = externalUrl(
    c,
    "/auth/google/callback"
  );

  const content = `
    <h1>Settings</h1>

    <div class="card">
      <h2 style="margin-top:0">Google Drive Connection</h2>
      ${
        hasToken
          ? `<p><span class="badge badge-ok">Connected</span> Google Drive is authorized.</p>
             <button class="btn btn-outline" id="reconnect-btn" style="margin-top:0.5rem">Reconnect Google Drive</button>
             <script>
               document.getElementById('reconnect-btn').addEventListener('click', async (e) => {
                 e.preventDefault();
                 if (!confirm('This will disconnect the current Google Drive connection and start a new authorization. Continue?')) return;
                 await fetch('/api/settings/google_refresh_token', { method: 'DELETE' });
                 const resp = await fetch('/api/auth/google/url');
                 const data = await resp.json();
                 window.location.href = data.url;
               });
             </script>`
          : `<p><span class="badge badge-warn">Not connected</span> Authorize access to Google Drive.</p>
             <p><a href="/api/auth/google/url" class="btn" id="auth-btn">Connect Google Drive</a></p>
             <script>
               document.getElementById('auth-btn').addEventListener('click', async (e) => {
                 e.preventDefault();
                 const resp = await fetch('/api/auth/google/url');
                 const data = await resp.json();
                 window.location.href = data.url;
               });
             </script>`
      }
      <p class="text-muted">OAuth redirect URI for Google Cloud Console:<br><code>${escapeHtml(redirectUri)}</code></p>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Notification Email</h2>
      <div class="form-group">
        <label>Email Address</label>
        <input id="notif-email" value="${escapeHtml(settingsMap["notification_email_override"])}" placeholder="email@example.com" />
      </div>
      <button class="btn" onclick="apiPut('/api/settings/notification_email_override', { value: document.getElementById('notif-email').value })">Save</button>
    </div>

    <div class="card">
      <h2 style="margin-top:0">Job Queue Concurrency</h2>
      <p class="text-muted">Maximum jobs processed in parallel. Applies within a few seconds — no redeploy — and persists across restarts. Higher is faster until API rate limits or memory bind.</p>
      <div style="display:flex;gap:0.5rem;align-items:center">
        <input id="concurrency-input" type="number" min="1" max="200" style="max-width:120px" />
        <button class="btn" id="concurrency-save">Save</button>
        <span id="concurrency-status" class="text-muted"></span>
      </div>
      <script>
        (function() {
          var input = document.getElementById('concurrency-input');
          var btn = document.getElementById('concurrency-save');
          var status = document.getElementById('concurrency-status');
          async function load() {
            try {
              var r = await fetch('/api/queue/concurrency');
              var d = await r.json();
              input.value = d.value;
              status.textContent = 'current: ' + d.value +
                ' (default ' + d.default + ', max ' + d.max + ')';
            } catch (e) { status.textContent = ''; }
          }
          btn.addEventListener('click', async function() {
            var v = parseInt(input.value, 10);
            btn.disabled = true;
            try {
              var r = await fetch('/api/queue/concurrency', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ value: v })
              });
              var d = await r.json();
              status.textContent = r.ok
                ? ('set to ' + d.value + ' — ' + d.note)
                : (d.error || 'error');
            } catch (e) { status.textContent = 'error'; }
            btn.disabled = false;
          });
          load();
        })();
      </script>
    </div>

    <div class="card">
      <h2 style="margin-top:0">MCP API Keys</h2>
      <p class="text-muted">API keys allow Claude Desktop (or other MCP clients) to query case data via the read-only MCP API.</p>
      <div id="mcp-keys-list" style="margin:1rem 0">
        <p class="text-muted">Loading…</p>
      </div>
      <div style="display:flex;gap:0.5rem;align-items:center;margin-top:0.75rem">
        <input id="mcp-key-name" type="text" placeholder="Key name (optional)" style="flex:1;max-width:300px" />
        <button class="btn" id="mcp-create-btn">Create Key</button>
      </div>
      <script>
        (function() {
          var list = document.getElementById('mcp-keys-list');
          var nameInput = document.getElementById('mcp-key-name');
          var createBtn = document.getElementById('mcp-create-btn');

          function esc(s) {
            var d = document.createElement('div');
            d.textContent = s || '';
            return d.innerHTML;
          }

          async function loadKeys() {
            try {
              var resp = await fetch('/api/mcp/keys');
              var keys = await resp.json();
              if (!keys.length) {
                list.innerHTML = '<p class="text-muted">No API keys yet.</p>';
                return;
              }
              list.innerHTML = '<table style="width:100%;font-size:0.85rem;border-collapse:collapse">'
                + '<thead><tr style="text-align:left;border-bottom:1px solid #ddd">'
                + '<th style="padding:0.4rem 0.5rem">Name</th>'
                + '<th style="padding:0.4rem 0.5rem">Key</th>'
                + '<th style="padding:0.4rem 0.5rem">Created</th>'
                + '<th style="padding:0.4rem 0.5rem"></th>'
                + '</tr></thead><tbody>'
                + keys.map(function(k) {
                    return '<tr style="border-bottom:1px solid #f0f0f0">'
                      + '<td style="padding:0.4rem 0.5rem">' + esc(k.name || '(unnamed)') + '</td>'
                      + '<td style="padding:0.4rem 0.5rem">'
                      +   '<code class="mcp-key-masked" id="key-val-' + esc(k.id) + '" style="font-size:0.8rem;background:#f5f5f5;padding:0.15rem 0.4rem;border-radius:3px;user-select:all">'
                      +     esc(k.preview)
                      +   '</code>'
                      +   '<button class="btn btn-outline" style="margin-left:0.4rem;padding:0.15rem 0.5rem;font-size:0.75rem" onclick="toggleKey(this,\\''+esc(k.id)+'\\',\\''+esc(k.key)+'\\',\\''+esc(k.preview)+'\\')">'
                      +     'Show'
                      +   '</button>'
                      + '</td>'
                      + '<td style="padding:0.4rem 0.5rem" class="text-muted">' + esc(k.createdAt) + '</td>'
                      + '<td style="padding:0.4rem 0.5rem">'
                      +   '<button class="btn btn-outline" style="padding:0.15rem 0.5rem;font-size:0.75rem;color:#c00" onclick="revokeKey(\\''+esc(k.id)+'\\')">Revoke</button>'
                      + '</td>'
                      + '</tr>';
                  }).join('')
                + '</tbody></table>';
            } catch(e) {
              list.innerHTML = '<p style="color:red">Failed to load keys</p>';
            }
          }

          window.toggleKey = function(btn, id, full, preview) {
            var el = document.getElementById('key-val-' + id);
            if (btn.textContent === 'Show') {
              el.textContent = full;
              btn.textContent = 'Hide';
            } else {
              el.textContent = preview;
              btn.textContent = 'Show';
            }
          };

          window.revokeKey = async function(id) {
            if (!confirm('Revoke this API key? Any MCP client using it will immediately lose access.')) return;
            await fetch('/api/mcp/keys/' + id, { method: 'DELETE' });
            loadKeys();
          };

          createBtn.addEventListener('click', async function() {
            createBtn.disabled = true;
            try {
              var resp = await fetch('/api/mcp/keys', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: nameInput.value.trim() })
              });
              var data = await resp.json();
              nameInput.value = '';
              loadKeys();
            } catch(e) {
              alert('Failed to create key');
            } finally {
              createBtn.disabled = false;
            }
          });

          loadKeys();
        })();
      </script>
    </div>
  `;

  return c.html(layout("Settings", content));
});

// ── Google OAuth Callback ─────────────────────────────

ui.get("/auth/google/callback", async (c) => {
  const code = c.req.query("code");
  const error = c.req.query("error");

  if (error) {
    logger.error(`[auth] Google OAuth denied: ${error}`);
    return c.html(
      layout(
        "Auth Error",
        `<div class="card"><h2>Authorization Failed</h2><p>${escapeHtml(error)}</p><a href="/settings">Back to Settings</a></div>`
      )
    );
  }

  if (!code) {
    logger.warn(`[auth] OAuth callback with no code`);
    return c.html(
      layout(
        "Auth Error",
        '<div class="card"><h2>No authorization code</h2><a href="/settings">Back to Settings</a></div>'
      )
    );
  }

  try {
    const redirectUri = externalUrl(
      c,
      "/auth/google/callback"
    );
    const tokens = await GoogleDriveService.exchangeCode(
      code,
      c.env.GOOGLE_CLIENT_ID,
      c.env.GOOGLE_CLIENT_SECRET,
      redirectUri
    );

    await c.env.DB
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES ('google_refresh_token', ?, datetime('now'))
         ON CONFLICT(key) DO UPDATE
         SET value = excluded.value, updated_at = datetime('now')`
      )
      .bind(tokens.refresh_token)
      .run();

    logger.info("[auth] Google Drive connected successfully");
    return c.redirect("/settings");
  } catch (err) {
    const msg =
      err instanceof Error ? err.message : String(err);
    logger.error("[auth] Google OAuth exchange failed", msg);
    return c.html(
      layout(
        "Auth Error",
        `<div class="card"><h2>Authorization Failed</h2><p>${escapeHtml(msg)}</p><a href="/settings">Back to Settings</a></div>`
      )
    );
  }
});

// ── Helpers ───────────────────────────────────────────

function csvEscape(str: string): string {
  if (
    str.includes(",") ||
    str.includes('"') ||
    str.includes("\n")
  ) {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

export default ui;
