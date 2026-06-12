import { D1Like } from "../db.js";

let _db: D1Like | null = null;

export function initLogger(db: D1Like): void {
  _db = db;
}

export function log(
  level: "info" | "warn" | "error",
  message: string,
  detail?: string
): void {
  // Extract source from [brackets] if present
  const srcMatch = message.match(/^\[(\w+)\]\s*/);
  const source = srcMatch ? srcMatch[1] : "app";
  const cleanMsg = srcMatch
    ? message.slice(srcMatch[0].length)
    : message;

  const prefix =
    level === "error"
      ? "\x1b[31m[ERROR]\x1b[0m"
      : level === "warn"
        ? "\x1b[33m[WARN]\x1b[0m"
        : "\x1b[36m[INFO]\x1b[0m";

  const ts = new Date().toISOString().slice(11, 19);
  const line = `${ts} ${prefix} [${source}] ${cleanMsg}`;

  if (level === "error") {
    console.error(line, detail || "");
  } else {
    console.log(line);
  }

  if (_db) {
    try {
      _db
        .prepare(
          `INSERT INTO app_log (level, source, message, detail)
           VALUES (?, ?, ?, ?)`
        )
        .bind(level, source, cleanMsg, detail || null)
        .run();
    } catch {
      // Don't let logging failures break the app
    }
  }
}

export const logger = {
  info: (message: string) => log("info", message),
  warn: (message: string, detail?: string) =>
    log("warn", message, detail),
  error: (message: string, detail?: string) =>
    log("error", message, detail),
};
