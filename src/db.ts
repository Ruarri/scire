import { readFileSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

// By default pg returns BIGINT (type OID 20 — from COUNT(*),
// SUM(int), etc.) as a string for safety against values
// beyond Number.MAX_SAFE_INTEGER. Our counters are tiny, so
// parse them as Number to match sqlite's behavior — prevents
// `0 + row.cnt` from becoming string concatenation ("011"
// instead of 11) in the queue summary and elsewhere.
pg.types.setTypeParser(20, (val) => parseInt(val, 10));

// D1-compatible adapter over Postgres via node-postgres.
// The interface mirrors the Cloudflare D1 API so every
// route handler / service keeps working unchanged. Schema
// is applied externally (via `npm run db:setup` locally or
// `render psql` in prod); this module only opens the pool
// and rewrites sqlite-flavored SQL where needed.

export interface D1Statement {
  bind(...args: unknown[]): D1Statement;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean }>;
}

export interface D1Like {
  prepare(sql: string): D1Statement;
  batch(
    statements: D1Statement[]
  ): Promise<{ success: boolean }[]>;
  close(): void;
}

// SQL is rewritten at prepare() time so route-level queries
// stay dialect-neutral-looking:
//   - `?` positional placeholders → `$1, $2, ...`
//   - `datetime('now')` → a to_char expression producing
//     the same `YYYY-MM-DD HH:MM:SS` UTC text format the
//     app already stores everywhere.
// Literal `?` inside string literals isn't a concern —
// no query in the codebase uses one.

const PG_NOW_TEXT =
  "to_char(now() at time zone 'utc', 'YYYY-MM-DD HH24:MI:SS')";

function translateSql(sql: string): string {
  const withNow = sql.replace(/datetime\('now'\)/g, PG_NOW_TEXT);
  let i = 0;
  return withNow.replace(/\?/g, () => `$${++i}`);
}

type PgQueryRunner = pg.Pool | pg.PoolClient;

class PgD1Statement implements D1Statement {
  readonly sql: string;
  params: unknown[] = [];
  private runner: PgQueryRunner;

  constructor(runner: PgQueryRunner, sql: string) {
    this.runner = runner;
    this.sql = translateSql(sql);
  }

  bind(...args: unknown[]): D1Statement {
    this.params = args;
    return this;
  }

  async first<T = Record<string, unknown>>(): Promise<T | null> {
    const result = await this.runner.query(this.sql, this.params);
    return (result.rows[0] as T) ?? null;
  }

  async all<T = Record<string, unknown>>(): Promise<{
    results: T[];
  }> {
    const result = await this.runner.query(this.sql, this.params);
    return { results: result.rows as T[] };
  }

  async run(): Promise<{ success: boolean }> {
    await this.runner.query(this.sql, this.params);
    return { success: true };
  }

  // Used by PgD1Like.batch to temporarily retarget this
  // statement at a transactional client.
  _setRunner(runner: PgQueryRunner): void {
    this.runner = runner;
  }
}

class PgD1Like implements D1Like {
  private pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new pg.Pool({ connectionString });
  }

  prepare(sql: string): D1Statement {
    return new PgD1Statement(this.pool, sql);
  }

  async batch(
    statements: D1Statement[]
  ): Promise<{ success: boolean }[]> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const results: { success: boolean }[] = [];
      for (const s of statements) {
        // Every statement in batch() is produced by our
        // prepare() so this cast is safe.
        (s as PgD1Statement)._setRunner(client);
        await s.run();
        results.push({ success: true });
      }
      await client.query("COMMIT");
      return results;
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  close(): void {
    this.pool.end().catch(() => {});
  }
}

// Public factory — opens the pool. Call once at boot.
export function initDatabase(connectionString: string): D1Like {
  return new PgD1Like(connectionString);
}

// Apply schema.pg.sql to the given database. Idempotent
// (CREATE TABLE IF NOT EXISTS). Used by local setup; prod
// applies schema via `render psql`.
export async function applySchema(
  connectionString: string
): Promise<void> {
  const __dirname = dirname(fileURLToPath(import.meta.url));
  const path = resolve(__dirname, "..", "schema.pg.sql");
  if (!existsSync(path)) {
    throw new Error(`Schema file not found at ${path}`);
  }
  const sql = readFileSync(path, "utf-8");

  const pool = new pg.Pool({ connectionString });
  try {
    await pool.query(sql);
  } finally {
    await pool.end();
  }
}
