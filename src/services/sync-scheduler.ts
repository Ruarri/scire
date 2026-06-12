// Periodic Drive sync — queues a sync job for every
// active case at a fixed interval. The actual Drive API
// work happens in the queue handler, so this scheduler
// stays cheap and idempotent: a missed tick just means
// the next one queues a fresh job.
//
// Defaults to business-hours-only (9a–6p America/New_York,
// weekdays) because new discovery files don't typically
// land on lawyers' Drives at 3am on a Sunday and every
// off-hours sync still costs Drive API quota.

import { D1Like } from "../db.js";
import { QueueSender, SyncMessage } from "../types.js";
import { logger } from "./logger.js";

export interface SyncScheduleConfig {
  // IANA timezone, e.g. "America/New_York". Used for
  // business-hours and weekday checks.
  timezone: string;
  // Business hours window — local hour-of-day, 0-23.
  // Inclusive start, exclusive end. Set startHour=0 and
  // endHour=24 to run 24/7.
  startHour: number;
  endHour: number;
  // Skip Saturdays and Sundays (in `timezone`).
  skipWeekends: boolean;
}

const DEFAULT_CONFIG: SyncScheduleConfig = {
  timezone: "America/New_York",
  startHour: 9,
  endHour: 18,
  skipWeekends: true,
};

export class SyncScheduler {
  private db: D1Like;
  private queue: QueueSender;
  private config: SyncScheduleConfig;
  private interval: ReturnType<typeof setInterval> | null =
    null;

  constructor(
    db: D1Like,
    queue: QueueSender,
    config: Partial<SyncScheduleConfig> = {}
  ) {
    this.db = db;
    this.queue = queue;
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  start(intervalMs: number): void {
    if (intervalMs <= 0) {
      logger.info(
        "[sync-scheduler] disabled (interval <= 0)"
      );
      return;
    }
    const { startHour, endHour, timezone, skipWeekends } =
      this.config;
    logger.info(
      `[sync-scheduler] started (every ${intervalMs}ms, ` +
        `${startHour}:00-${endHour}:00 ${timezone}` +
        `${skipWeekends ? ", weekdays only" : ""})`
    );
    this.interval = setInterval(
      () => void this.runOnce(),
      intervalMs
    );
    // Deliberately no on-startup tick — historic behavior
    // waits a full interval before the first sync, which
    // keeps dev restarts from hammering Drive. Callers
    // that want immediate sync can invoke runOnce()
    // explicitly after start().
  }

  stop(): void {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  async runOnce(): Promise<void> {
    if (!this.isWithinBusinessHours(new Date())) {
      return;
    }

    const cases = await this.db
      .prepare(
        "SELECT id FROM cases WHERE status = 'active'"
      )
      .all<{ id: string }>();

    for (const cs of cases.results || []) {
      await this.queue.send({
        type: "sync",
        caseId: cs.id,
      } satisfies SyncMessage);
    }

    if (cases.results && cases.results.length > 0) {
      logger.info(
        `[sync-scheduler] Queued sync for ${cases.results.length} case(s)`
      );
    }
  }

  // Public so tests / a future status endpoint can ask
  // whether the next tick is going to do anything.
  isWithinBusinessHours(now: Date): boolean {
    const { timezone, startHour, endHour, skipWeekends } =
      this.config;
    const fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hour: "2-digit",
      hour12: false,
      weekday: "short",
    });
    const parts = fmt.formatToParts(now);
    const hourStr =
      parts.find((p) => p.type === "hour")?.value ?? "0";
    // Intl returns "24" for midnight in en-US 2-digit
    // 24-hour format — normalize to 0.
    const hour = parseInt(hourStr, 10) % 24;
    const weekday =
      parts.find((p) => p.type === "weekday")?.value ?? "";

    if (
      skipWeekends &&
      (weekday === "Sat" || weekday === "Sun")
    ) {
      return false;
    }
    return hour >= startHour && hour < endHour;
  }
}
