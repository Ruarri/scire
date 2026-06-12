// MCP API auth and security tests.
//
// Verifies that:
// 1. Every /api/mcp/* endpoint rejects requests without
//    a valid API key (401)
// 2. Non-GET methods are blocked (405) — read-only surface
// 3. Key generation works and generated keys grant access
// 4. Key revocation immediately blocks access

import { describe, it, expect, beforeAll } from "vitest";
import { Hono } from "hono";
import { Env } from "../src/types.js";
import mcp, { hashKey } from "../src/routes/mcp.js";
import { D1Like, D1Statement } from "../src/db.js";

// ── In-memory mock D1Like ────────────────────────────

interface MockKey {
  id: string;
  name: string;
  key_value: string;
  key_hash: string;
  created_at: string;
}

class MockStatement implements D1Statement {
  private keys: MockKey[];
  private sql: string;
  private params: unknown[] = [];

  constructor(keys: MockKey[], sql: string) {
    this.keys = keys;
    this.sql = sql;
  }

  bind(...args: unknown[]): D1Statement {
    this.params = args;
    return this;
  }

  async first<T = Record<string, unknown>>(): Promise<
    T | null
  > {
    // Auth check: lookup key by hash
    if (
      this.sql.includes("mcp_api_keys") &&
      this.sql.includes("key_hash")
    ) {
      const hash = this.params[0] as string;
      const found = this.keys.find(
        (k) => k.key_hash === hash
      );
      if (found) return { id: found.id } as T;
      return null;
    }
    // Cases lookup
    if (
      this.sql.includes("FROM cases") &&
      this.sql.includes("WHERE id")
    ) {
      return {
        id: "test_case",
        name: "Test Case",
        description: null,
        bates_prefix: "D",
        status: "active",
        bates_validation_status: "pending",
        created_at: "2026-01-01 00:00:00",
        updated_at: "2026-01-01 00:00:00",
      } as T;
    }
    // Documents lookup
    if (
      this.sql.includes("FROM documents") &&
      this.sql.includes("WHERE id")
    ) {
      return {
        id: "test_doc",
        case_id: "test_case",
        filename: "test.pdf",
        mime_type: "application/pdf",
        document_type: "Medical Record",
        summary: "A test document",
        status: "completed",
        pipeline_stage: "ready",
        page_count: 10,
        has_bates_range: 1,
        document_date: null,
        author: null,
        validation_notes: null,
        google_drive_file_id: "abc",
        file_size: 1000,
        error_message: null,
        google_drive_modified_at: null,
        file_checksum: null,
        processed_at: null,
        created_at: "2026-01-01 00:00:00",
        updated_at: "2026-01-01 00:00:00",
      } as T;
    }
    // Default counts
    if (this.sql.includes("COUNT")) {
      return {
        cnt: 0, total: 0, completed: 0,
        errored: 0, total_pages: 0,
      } as T;
    }
    return null;
  }

  async all<T = Record<string, unknown>>(): Promise<{
    results: T[];
  }> {
    // List keys
    if (
      this.sql.includes("FROM mcp_api_keys") &&
      this.sql.includes("ORDER BY")
    ) {
      return { results: this.keys as unknown as T[] };
    }
    return { results: [] };
  }

  async run(): Promise<{ success: boolean }> {
    // Insert key
    if (this.sql.includes("INSERT INTO mcp_api_keys")) {
      this.keys.push({
        id: this.params[0] as string,
        name: this.params[1] as string,
        key_value: this.params[2] as string,
        key_hash: this.params[3] as string,
        created_at: "2026-01-01 00:00:00",
      });
    }
    // Delete key
    if (
      this.sql.includes("DELETE FROM mcp_api_keys")
    ) {
      const id = this.params[0] as string;
      const idx = this.keys.findIndex(
        (k) => k.id === id
      );
      if (idx >= 0) this.keys.splice(idx, 1);
    }
    return { success: true };
  }
}

class MockD1 implements D1Like {
  keys: MockKey[] = [];

  prepare(sql: string): D1Statement {
    return new MockStatement(this.keys, sql);
  }

  async batch(
    statements: D1Statement[]
  ): Promise<{ success: boolean }[]> {
    return statements.map(() => ({ success: true }));
  }

  close(): void {}

  // Seed a key for testing
  seedKey(raw: string): void {
    this.keys.push({
      id: "seed_key_id",
      name: "test",
      key_value: raw,
      key_hash: hashKey(raw),
      created_at: "2026-01-01 00:00:00",
    });
  }
}

// ── Test app setup ───────────────────────────────────

function buildApp(db: D1Like) {
  const app = new Hono<{ Bindings: Env }>();

  app.use("*", async (c, next) => {
    if (!c.env) {
      (c as unknown as { env: Partial<Env> }).env = {};
    }
    c.env.DB = db;
    return next();
  });

  app.route("/api/mcp", mcp);
  return app;
}

// Every MCP GET endpoint that should require API key
const ALL_GET_ENDPOINTS = [
  "/api/mcp/cases",
  "/api/mcp/cases/test_case",
  "/api/mcp/cases/test_case/overview",
  "/api/mcp/cases/test_case/timeline",
  "/api/mcp/cases/test_case/individuals",
  "/api/mcp/cases/test_case/bates-index",
  "/api/mcp/cases/test_case/documents",
  "/api/mcp/cases/test_case/search?q=test",
  "/api/mcp/cases/test_case/bates/D001",
  "/api/mcp/documents/test_doc",
  "/api/mcp/documents/test_doc/pages",
  "/api/mcp/documents/test_doc/timeline",
];

// ── Tests ────────────────────────────────────────────

describe("MCP auth — no key", () => {
  const db = new MockD1();
  const app = buildApp(db);

  for (const path of ALL_GET_ENDPOINTS) {
    it(`401 without key: GET ${path}`, async () => {
      const res = await app.request(path);
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body).toHaveProperty("error");
      expect(body.error).toMatch(/Missing X-MCP-Key/);
    });
  }
});

describe("MCP auth — bad key", () => {
  const db = new MockD1();
  const app = buildApp(db);

  beforeAll(() => {
    db.seedKey("mcp_valid_key");
  });

  for (const path of ALL_GET_ENDPOINTS) {
    it(`401 with bad key: GET ${path}`, async () => {
      const res = await app.request(path, {
        headers: { "X-MCP-Key": "mcp_wrong_key" },
      });
      expect(res.status).toBe(401);
      const body = await res.json();
      expect(body.error).toMatch(/Invalid API key/);
    });
  }
});

describe("MCP auth — valid key", () => {
  const db = new MockD1();
  const app = buildApp(db);
  const validKey = "mcp_valid_key_for_access";

  beforeAll(() => {
    db.seedKey(validKey);
  });

  for (const path of ALL_GET_ENDPOINTS) {
    it(`access granted: GET ${path}`, async () => {
      const res = await app.request(path, {
        headers: { "X-MCP-Key": validKey },
      });
      // Auth passed — never 401 or 405
      expect(res.status).not.toBe(401);
      expect(res.status).not.toBe(405);
    });
  }
});

describe("MCP — read-only enforcement", () => {
  const db = new MockD1();
  const app = buildApp(db);
  const validKey = "mcp_valid_key_readonly";

  beforeAll(() => {
    db.seedKey(validKey);
  });

  const methods = [
    "POST", "PUT", "PATCH", "DELETE",
  ] as const;

  for (const method of methods) {
    it(`405 ${method} /api/mcp/cases`, async () => {
      const res = await app.request("/api/mcp/cases", {
        method,
        headers: { "X-MCP-Key": validKey },
      });
      expect(res.status).toBe(405);
      const body = await res.json();
      expect(body.error).toMatch(/read-only/);
    });

    it(`405 ${method} /api/mcp/documents/x`, async () => {
      const res = await app.request(
        "/api/mcp/documents/x",
        {
          method,
          headers: { "X-MCP-Key": validKey },
        }
      );
      expect(res.status).toBe(405);
    });
  }
});

describe("MCP — key management", () => {
  const db = new MockD1();
  const app = buildApp(db);

  it("POST /api/mcp/keys creates a named key", async () => {
    const res = await app.request("/api/mcp/keys", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "Claude Desktop",
      }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as {
      id: string;
      name: string;
      key: string;
    };
    expect(body.key).toMatch(/^mcp_/);
    expect(body.name).toBe("Claude Desktop");
    expect(body.id).toBeTruthy();

    // Generated key should work for auth
    const casesRes = await app.request(
      "/api/mcp/cases",
      { headers: { "X-MCP-Key": body.key } }
    );
    expect(casesRes.status).toBe(200);
  });

  it("GET /api/mcp/keys lists keys", async () => {
    const res = await app.request("/api/mcp/keys");
    expect(res.status).toBe(200);
    const body = await res.json() as Array<{
      id: string;
      name: string;
      key: string;
      preview: string;
    }>;
    expect(body.length).toBeGreaterThan(0);
    expect(body[0]).toHaveProperty("preview");
    expect(body[0]).toHaveProperty("key");
    expect(body[0]).toHaveProperty("name");
  });

  it("DELETE /api/mcp/keys/:id revokes a key", async () => {
    // Create a key first
    const createRes = await app.request(
      "/api/mcp/keys",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "to revoke" }),
      }
    );
    const created = await createRes.json() as {
      id: string;
      key: string;
    };

    // Verify it works
    const before = await app.request(
      "/api/mcp/cases",
      { headers: { "X-MCP-Key": created.key } }
    );
    expect(before.status).toBe(200);

    // Revoke it
    const delRes = await app.request(
      `/api/mcp/keys/${created.id}`,
      { method: "DELETE" }
    );
    expect(delRes.status).toBe(200);

    // Verify it no longer works
    const after = await app.request(
      "/api/mcp/cases",
      { headers: { "X-MCP-Key": created.key } }
    );
    expect(after.status).toBe(401);
  });

  it("key management does not require MCP key", async () => {
    // No X-MCP-Key header needed for key endpoints
    const res = await app.request("/api/mcp/keys");
    expect(res.status).toBe(200);
  });
});

describe("MCP — response shape", () => {
  const db = new MockD1();
  const app = buildApp(db);
  const validKey = "mcp_valid_key_shape";

  beforeAll(() => {
    db.seedKey(validKey);
  });

  it("GET /api/mcp/cases returns an array", async () => {
    const res = await app.request("/api/mcp/cases", {
      headers: { "X-MCP-Key": validKey },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(Array.isArray(body)).toBe(true);
  });

  it("case detail includes url field", async () => {
    const res = await app.request(
      "/api/mcp/cases/test_case",
      { headers: { "X-MCP-Key": validKey } }
    );
    expect(res.status).toBe(200);
    const body = await res.json() as Record<
      string, unknown
    >;
    expect(body).toHaveProperty("id");
    expect(body).toHaveProperty("name");
    expect(body).toHaveProperty("url");
    expect(body).toHaveProperty("documents");
  });

  it("document detail includes url field", async () => {
    const res = await app.request(
      "/api/mcp/documents/test_doc",
      { headers: { "X-MCP-Key": validKey } }
    );
    expect(res.status).toBe(200);
    const body = await res.json() as Record<
      string, unknown
    >;
    expect(body).toHaveProperty("id");
    expect(body).toHaveProperty("filename");
    expect(body).toHaveProperty("url");
    expect(body).toHaveProperty("pages");
  });

  it("search requires q parameter", async () => {
    const res = await app.request(
      "/api/mcp/cases/test_case/search",
      { headers: { "X-MCP-Key": validKey } }
    );
    expect(res.status).toBe(400);
    const body = await res.json() as Record<
      string, unknown
    >;
    expect(body.error).toMatch(/required/i);
  });
});
