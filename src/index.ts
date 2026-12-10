import "dotenv/config";
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { Env } from "./types.js";
import { initDatabase } from "./db.js";
import {
  initJobQueue,
  createQueueSender,
  JobProcessor,
} from "./queue.js";
import { Heartbeat } from "./services/heartbeat.js";
import { SyncScheduler } from "./services/sync-scheduler.js";
import { basicAuth } from "./middleware/auth.js";
import { handleMessage } from "./queues/handlers.js";
import { cleanupPdfCache } from "./services/pdf.js";
import { initLogger } from "./services/logger.js";
import api from "./routes/api.js";
import mcp from "./routes/mcp.js";
import ui from "./routes/ui.js";
import {
  mountRemoteMcp,
  isRemoteMcpPath,
} from "./routes/mcp-remote.js";

// ── Initialize database ──────────────────────────────

// DATABASE_URL is required — Render wires it from the
// managed Postgres instance (see render.yaml); locally
// set it in .env after `npm run db:setup`.
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error(
    "DATABASE_URL is required. For local dev:\n" +
      "  createdb scire && npm run db:setup\n" +
      "  echo 'DATABASE_URL=postgresql://localhost:5432/scire' >> .env"
  );
  process.exit(1);
}
const db = initDatabase(DATABASE_URL);
initJobQueue(db);
initLogger(db);

// ── Build environment ────────────────────────────────

const env: Env = {
  DB: db,
  SYNC_QUEUE: createQueueSender(db, "sync"),
  DOCUMENT_QUEUE: createQueueSender(db, "document"),
  PAGE_QUEUE: createQueueSender(db, "page"),
  TIMELINE_QUEUE: createQueueSender(db, "timeline"),
  NOTIFICATION_QUEUE: createQueueSender(
    db,
    "notification"
  ),
  BASIC_AUTH_USER: process.env.BASIC_AUTH_USER || "",
  BASIC_AUTH_PASS: process.env.BASIC_AUTH_PASS || "",
  GOOGLE_CLIENT_ID: process.env.GOOGLE_CLIENT_ID || "",
  GOOGLE_CLIENT_SECRET:
    process.env.GOOGLE_CLIENT_SECRET || "",
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || "",
  OPENAI_API_KEY: process.env.OPENAI_API_KEY || "",
  RESEND_API_KEY: process.env.RESEND_API_KEY,
  NOTIFICATION_EMAIL: process.env.NOTIFICATION_EMAIL,
};

// ── Hono app ─────────────────────────────────────────

const app = new Hono<{ Bindings: Env }>();

// Inject env into every request context
app.use("*", async (c, next) => {
  // Hono's Bindings come from c.env — we set them here
  // so route handlers can access c.env.DB etc.
  Object.assign(c.env, env);
  return next();
});

// Basic auth protects everything EXCEPT MCP data
// endpoints (which use their own API key auth).
// Key management (/api/mcp/keys*) goes through basic
// auth so only admins can create/list/revoke keys.
app.use("*", async (c, next) => {
  const path = c.req.path;
  const isMcpKeyMgmt =
    path === "/api/mcp/keys" ||
    path.startsWith("/api/mcp/keys/");
  if (path.startsWith("/api/mcp/") && !isMcpKeyMgmt) {
    return next();
  }
  // Remote MCP endpoint authenticates with its own key.
  if (isRemoteMcpPath(path)) {
    return next();
  }
  return basicAuth(c, next);
});

mountRemoteMcp(app);
app.route("/api/mcp", mcp);
app.route("/api", api);
app.route("/", ui);

app.get("/health", (c) => c.json({ ok: true }));

// ── Start job processor ──────────────────────────────

// Concurrency is env-tunable. 50 default. All job types
// are cheap — qpdf replaced pdf-lib for page slicing so
// OCR jobs use <10 MB Node-side regardless of source size;
// download semaphore (MAX_CONCURRENT_DOWNLOADS) caps the
// in-flight Drive fetches separately.
const JOB_CONCURRENCY = parseInt(
  process.env.JOB_CONCURRENCY || "50",
  10
);
const processor = new JobProcessor(
  db,
  env,
  handleMessage,
  JOB_CONCURRENCY
);
processor.start(3000);

// Heartbeat — self-healing for known stuck conditions.
// HEARTBEAT_INTERVAL_SEC=0 disables it (useful when
// debugging to avoid concurrent automation).
const HEARTBEAT_INTERVAL_SEC = parseInt(
  process.env.HEARTBEAT_INTERVAL_SEC || "120",
  10
);
const heartbeat = new Heartbeat(db, env);
heartbeat.start(HEARTBEAT_INTERVAL_SEC * 1000);

// ── Recurring services ───────────────────────────────

// Drive sync. Defaults: hourly, 9a-6p America/New_York,
// weekdays only — discovery files don't change at 3am.
// SYNC_INTERVAL_MIN=0 disables. SYNC_TZ /
// SYNC_BUSINESS_HOURS_START / SYNC_BUSINESS_HOURS_END /
// SYNC_INCLUDE_WEEKENDS override the window.
const SYNC_INTERVAL_MIN = parseInt(
  process.env.SYNC_INTERVAL_MIN || "60",
  10
);
const syncScheduler = new SyncScheduler(db, env.SYNC_QUEUE, {
  timezone: process.env.SYNC_TZ || "America/New_York",
  startHour: parseInt(
    process.env.SYNC_BUSINESS_HOURS_START || "9",
    10
  ),
  endHour: parseInt(
    process.env.SYNC_BUSINESS_HOURS_END || "18",
    10
  ),
  skipWeekends: process.env.SYNC_INCLUDE_WEEKENDS !== "true",
});
syncScheduler.start(SYNC_INTERVAL_MIN * 60 * 1000);

// DB backups are handled by Render (automated daily
// snapshots on the managed Postgres instance). No
// app-level cron needed.

// ── Start HTTP server ────────────────────────────────

const PORT = parseInt(process.env.PORT || "3000", 10);

serve({ fetch: app.fetch, port: PORT }, (info) => {
  console.log(`
  ╔═══════════════════════════════════════╗
  ║           SCIRE is running            ║
  ║                                       ║
  ║   http://localhost:${String(info.port).padEnd(5)}              ║
  ║                                       ║
  ║   Queue processor: active             ║
  ║   Drive sync: business hours          ║
  ╚═══════════════════════════════════════╝
  `);
});

// Graceful shutdown — on SIGTERM (tsx watch reload,
// container stop) or SIGINT (Ctrl-C), stop polling for new
// jobs and wait up to 30s for in-flight ones to finish
// before exiting. Prevents killed mid-fetch API calls from
// burning budget on every code edit in dev.
let shuttingDown = false;
async function gracefulShutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    console.log(`\n${signal} received again — forcing exit`);
    process.exit(1);
  }
  shuttingDown = true;
  console.log(`\n${signal} received — draining jobs…`);
  heartbeat.stop();
  syncScheduler.stop();
  try {
    await processor.drainAndStop(30000);
  } catch (err) {
    console.error("Drain error:", err);
  }
  await cleanupPdfCache().catch(() => {});
  db.close();
  process.exit(0);
}

process.on("SIGINT", () => {
  void gracefulShutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void gracefulShutdown("SIGTERM");
});
