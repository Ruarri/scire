import { D1Like } from "./db.js";
import { QueueMessage, QueueSender, Env } from "./types.js";
import { generateId } from "./services/db.js";
import { logger } from "./services/logger.js";

// Postgres-backed job queue. Jobs are stored in the
// `job_queue` table and processed by a polling loop.

const CREATE_TABLE = `
CREATE TABLE IF NOT EXISTS job_queue (
  id TEXT PRIMARY KEY,
  queue TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  run_after TEXT NOT NULL DEFAULT (datetime('now')),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
)`;

const CREATE_INDEX = `
CREATE INDEX IF NOT EXISTS idx_job_queue_status
  ON job_queue(queue, status)`;

export function initJobQueue(db: D1Like): void {
  // We run these synchronously via the raw prepare
  db.prepare(CREATE_TABLE).run();
  db.prepare(CREATE_INDEX).run();
}

// Creates a QueueSender that inserts jobs into job_queue
export function createQueueSender(
  db: D1Like,
  queueName: string
): QueueSender {
  return {
    async send(msg: unknown): Promise<void> {
      await db
        .prepare(
          `INSERT INTO job_queue (id, queue, payload)
           VALUES (?, ?, ?)`
        )
        .bind(
          generateId(),
          queueName,
          JSON.stringify(msg)
        )
        .run();
    },
  };
}

// Job processor — polls job_queue for pending jobs and
// processes them with the provided handler
export class JobProcessor {
  private db: D1Like;
  private handler: (
    msg: QueueMessage,
    env: Env
  ) => Promise<void>;
  private env: Env;
  private interval: ReturnType<typeof setInterval> | null =
    null;
  private processing = false;
  private activeJobs = 0;
  private concurrency: number;
  private defaultConcurrency: number;
  private lastConcurrencyCheck = 0;
  private draining = false;

  constructor(
    db: D1Like,
    env: Env,
    handler: (
      msg: QueueMessage,
      env: Env
    ) => Promise<void>,
    concurrency = 50
  ) {
    this.db = db;
    this.env = env;
    this.handler = handler;
    this.concurrency = concurrency;
    this.defaultConcurrency = concurrency;
  }

  // Re-read the effective concurrency from the `settings`
  // table so it can be tuned at runtime with no redeploy.
  // Cached for 5s. Falls back to the boot/env default when
  // the setting is absent, and clamps to a sane range.
  private async refreshConcurrency(): Promise<void> {
    const now = Date.now();
    if (now - this.lastConcurrencyCheck < 5000) return;
    this.lastConcurrencyCheck = now;
    try {
      const row = await this.db
        .prepare(
          "SELECT value FROM settings WHERE key = 'job_concurrency'"
        )
        .first<{ value: string }>();
      let target = this.defaultConcurrency;
      if (row && row.value) {
        const n = parseInt(row.value, 10);
        if (Number.isFinite(n)) {
          target = Math.max(1, Math.min(200, n));
        }
      }
      if (target !== this.concurrency) {
        logger.info(
          `[queue] concurrency ${this.concurrency} → ${target} (runtime setting)`
        );
        this.concurrency = target;
      }
    } catch {
      // Keep current concurrency if the read fails.
    }
  }

  start(pollIntervalMs = 3000): void {
    // Reset orphaned jobs from previous run. Fire-and-
    // forget so we don't block boot — the reset is
    // idempotent and any orphan the first poll misses gets
    // picked up on the next tick.
    this.db
      .prepare(
        `UPDATE job_queue SET status = 'pending',
         updated_at = datetime('now')
         WHERE status = 'processing'`
      )
      .run()
      .then(() =>
        logger.info("[queue] Reset orphaned processing jobs")
      )
      .catch((err) =>
        logger.error(
          "[queue] Orphan reset failed",
          String(err)
        )
      );
    logger.info(
      `[queue] Job processor started (poll: ${pollIntervalMs}ms, concurrency: ${this.concurrency})`
    );
    this.interval = setInterval(() => {
      this.poll();
    }, pollIntervalMs);
    // Run immediately on start
    this.poll();
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    logger.info("[queue] Job processor stopped");
  }

  // Graceful shutdown — stop claiming new jobs, wait for
  // in-flight ones to finish, then resolve. Returns when
  // either all active jobs drain or the timeout elapses.
  // After timeout, the caller can exit and any unfinished
  // job will be reset to 'pending' on next startup by the
  // orphan-reset at start(); we accept the wasted API call
  // rather than hard-killing the process instantly.
  async drainAndStop(timeoutMs = 30000): Promise<void> {
    this.draining = true;
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
    if (this.activeJobs === 0) {
      logger.info("[queue] Drain: no active jobs, stopping cleanly");
      return;
    }
    logger.info(
      `[queue] Drain: waiting for ${this.activeJobs} active job(s) (up to ${timeoutMs}ms)…`
    );
    const start = Date.now();
    while (this.activeJobs > 0) {
      if (Date.now() - start > timeoutMs) {
        logger.warn(
          `[queue] Drain timeout — exiting with ${this.activeJobs} job(s) still running; they will be requeued on next start`
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    logger.info(
      `[queue] Drain complete after ${Date.now() - start}ms`
    );
  }

  private async poll(): Promise<void> {
    if (this.processing || this.draining) return;
    this.processing = true;

    try {
      // Pick up any runtime concurrency change (cached 5s).
      await this.refreshConcurrency();

      // How many slots are free?
      const slotsAvailable =
        this.concurrency - this.activeJobs;
      if (slotsAvailable <= 0) return;

      // Fetch pending jobs ready to run.
      // Prioritize document/sync/timeline jobs over page
      // batches, and spread page batches across different
      // documents so small docs finish before the big ones.
      //
      const jobs = await this.db
        .prepare(
          `SELECT id, queue, payload, attempts, max_retries
           FROM job_queue
           WHERE status = 'pending'
             AND run_after <= datetime('now')
           ORDER BY
             CASE
               WHEN payload LIKE '%"type":"sync"%' THEN 0
               WHEN payload LIKE '%"type":"document"%' THEN 1
               WHEN payload LIKE '%"type":"case_bates_validate"%' THEN 2
               WHEN payload LIKE '%"type":"bates_retry"%' THEN 3
               WHEN payload LIKE '%"type":"doc_bates_validate"%' THEN 3
               WHEN payload LIKE '%"type":"bates_extract"%' THEN 4
               WHEN payload LIKE '%"type":"timeline"%' THEN 5
               WHEN payload LIKE '%"type":"case_timeline"%' THEN 5
               WHEN payload LIKE '%"type":"case_overview"%' THEN 5
               WHEN payload LIKE '%"type":"classify_document"%' THEN 5
               WHEN payload LIKE '%"type":"summary"%' THEN 6
               WHEN payload LIKE '%"type":"notification"%' THEN 7
               WHEN payload LIKE '%"type":"ocr"%' THEN 8
               ELSE 9
             END,
             attempts DESC,
             RANDOM()
           LIMIT ?`
        )
        .bind(slotsAvailable)
        .all<{
          id: string;
          queue: string;
          payload: string;
          attempts: number;
          max_retries: number;
        }>();

      if (!jobs.results || jobs.results.length === 0) {
        return;
      }

      // Launch jobs concurrently
      for (const job of jobs.results) {
        this.activeJobs++;
        this.processJob(job).finally(() => {
          this.activeJobs--;
        });
      }
    } catch (err) {
      logger.error("[queue] Poll error", err instanceof Error ? err.message : String(err));
    } finally {
      this.processing = false;
    }
  }

  private async processJob(job: {
    id: string;
    queue: string;
    payload: string;
    attempts: number;
    max_retries: number;
  }): Promise<void> {
    // Mark as processing
    await this.db
      .prepare(
        `UPDATE job_queue
         SET status = 'processing',
             attempts = attempts + 1,
             updated_at = datetime('now')
         WHERE id = ?`
      )
      .bind(job.id)
      .run();

    try {
      const msg = JSON.parse(job.payload) as QueueMessage;
      logger.info(
        `[queue] Processing ${msg.type} job ${job.id}`
      );
      await this.handler(msg, this.env);

      // Mark completed
      await this.db
        .prepare(
          `UPDATE job_queue
           SET status = 'completed',
               updated_at = datetime('now')
           WHERE id = ?`
        )
        .bind(job.id)
        .run();

      logger.info(
        `[queue] Completed ${msg.type} job ${job.id}`
      );
    } catch (err) {
      const errMsg =
        err instanceof Error ? err.message : String(err);
      logger.error(
        `[queue] Job ${job.id} failed:`,
        errMsg
      );

      if (job.attempts + 1 >= job.max_retries) {
        await this.db
          .prepare(
            `UPDATE job_queue
             SET status = 'failed',
                 last_error = ?,
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(errMsg, job.id)
          .run();
        logger.error(`[queue] Job ${job.id} permanently failed after ${job.attempts + 1} attempts`, errMsg);
      } else {
        // Exponential backoff: 10s, 40s, 90s, ...
        const delaySec = 10 * Math.pow(2, job.attempts);
        // Compute run_after in JS so the SQL is portable
        // between sqlite and pg (sqlite's multi-arg
        // datetime() isn't valid pg). Matches the
        // `YYYY-MM-DD HH:MM:SS` format stored elsewhere.
        const runAfter = new Date(
          Date.now() + delaySec * 1000
        )
          .toISOString()
          .replace("T", " ")
          .slice(0, 19);
        await this.db
          .prepare(
            `UPDATE job_queue
             SET status = 'pending',
                 last_error = ?,
                 run_after = ?,
                 updated_at = datetime('now')
             WHERE id = ?`
          )
          .bind(errMsg, runAfter, job.id)
          .run();
        logger.warn(`[queue] Job ${job.id} retry #${job.attempts + 1} in ${delaySec}s`, errMsg);
      }
    }
  }
}
