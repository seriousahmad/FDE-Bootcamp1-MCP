import { SELF, applyD1Migrations, env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { getHandler } from "../src/index";
import { getAuth } from "../src/auth";
import { authSchema } from "./d1-schema";
import {
  createNoteInput,
  deleteNoteInput,
  getNoteInput,
  listNotesInput,
} from "../src/notes-tools";
import {
  createOrderInput,
  getSalesSummaryInput,
  listOrdersInput,
} from "../src/business-tools";

const ENDPOINT = "https://example.com/mcp";
const PROTOCOL_VERSION = "2025-06-18";
const MODERN_PROTOCOL_VERSION = "2026-07-28";

// Every MCP request must carry an OAuth access token for the /mcp resource;
// `beforeAll` mints one through the real sign-up → authorize → consent →
// token flow and adds it here. Tests that exercise rejection rebuild headers
// without the Authorization entry.
const HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": PROTOCOL_VERSION,
};

// `subscriptions/listen` exists only on the 2026-07-28 revision, and modern
// requests must carry the per-request `_meta` envelope (protocolVersion +
// clientCapabilities) or the endpoint answers -32602.
const MODERN_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
};

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
};

type ToolDefinition = {
  name: string;
  description?: string;
  inputSchema?: { required?: string[]; additionalProperties?: boolean };
  outputSchema?: unknown;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

type PromptDefinition = {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
};

type ResourceDefinition = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: ToolResult & {
    tools?: ToolDefinition[];
    prompts?: PromptDefinition[];
    resources?: ResourceDefinition[];
    resourceTemplates?: Array<{ uriTemplate: string; name?: string }>;
    messages?: Array<{
      role: string;
      content: { type: string; text?: string };
    }>;
    description?: string;
  };
  error?: { code: number; message: string };
};

function parseMessages(text: string, contentType: string): JsonRpcMessage[] {
  if (contentType.includes("text/event-stream")) {
    const events: string[] = [];
    let data: string[] = [];

    for (const line of text.split(/\r?\n/)) {
      if (line === "") {
        if (data.length > 0) {
          events.push(data.join("\n"));
          data = [];
        }
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }

    if (data.length > 0) events.push(data.join("\n"));

    return events.map((event) => JSON.parse(event) as JsonRpcMessage);
  }

  return text ? [JSON.parse(text) as JsonRpcMessage] : [];
}

async function callRpc(
  id: number,
  method: string,
  params: Record<string, unknown>,
  headers: Record<string, string> = HEADERS,
): Promise<JsonRpcMessage> {
  const response = await SELF.fetch(ENDPOINT, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

  expect(response.status).toBe(200);

  const messages = parseMessages(
    await response.text(),
    response.headers.get("content-type") ?? "",
  );
  const message = messages.find(
    (candidate) =>
      candidate &&
      typeof candidate === "object" &&
      ("result" in candidate || "error" in candidate),
  );

  expect(message).toBeDefined();
  return message as JsonRpcMessage;
}

async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
  headers: Record<string, string> = HEADERS,
): Promise<{ id: JsonRpcMessage["id"]; result: ToolResult }> {
  const message = await callRpc(
    id,
    "tools/call",
    { name, arguments: args },
    headers,
  );

  expect(message.error).toBeUndefined();
  expect(message.result).toBeDefined();
  return { id: message.id, result: message.result as ToolResult };
}

// The sales tools talk to a remote Neon database, which suspends after
// inactivity. The first connection after an idle gap can fail while the
// compute resumes; the tools report that as a friendly isError. Retry once
// so a cold-start blip does not fail an otherwise deterministic read.
async function callReadTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ id: JsonRpcMessage["id"]; result: ToolResult }> {
  const first = await callTool(id, name, args);
  if (!first.result.isError) return first;
  return callTool(id, name, args);
}

function noteFrom(result: ToolResult): Record<string, unknown> {
  const structured = result.structuredContent as Record<string, unknown>;
  expect(structured).toBeDefined();
  return structured.note as Record<string, unknown>;
}

const AUTH_BASE = "https://example.com";

/** Applies the Better Auth schema once per stack and seeds the MCP resource row. */
async function ensureAuthSchema(): Promise<void> {
  const tables = await env.DB.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table'",
  ).all<{ name: string }>();
  if (!tables.results.some((table) => table.name === "user")) {
    await applyD1Migrations(env.DB, [
      { name: "better-auth", queries: authSchema },
    ]);
  }
  // The oauth-provider seeds configured resources on first use and then marks
  // the adapter as seeded for the whole isolate. Fresh per-test D1 stacks are
  // therefore never seeded by it, so DCR would 400 with invalid_target.
  const resource = new URL("/mcp", env.BETTER_AUTH_URL).href;
  await env.DB.prepare(
    `INSERT INTO "oauthResource" ("id", "identifier", "name", "disabled", "createdAt", "updatedAt")
     SELECT ?, ?, ?, 0, ?, ?
     WHERE NOT EXISTS (SELECT 1 FROM "oauthResource" WHERE "identifier" = ?)`,
  )
    .bind(
      crypto.randomUUID(),
      resource,
      "MCP resource",
      new Date().toISOString(),
      new Date().toISOString(),
      resource,
    )
    .run();
}

let signingKeyRow: Record<string, unknown> | undefined;

/**
 * Keeps one signing key for the whole file. Each isolated test DB would
 * otherwise mint its own key, and Better Auth's 30s JWKS refetch cooldown
 * would keep the verifier on the first test's key set, failing later tokens
 * with "invalid access token".
 */
async function ensureSigningKey(): Promise<void> {
  const select = env.DB.prepare(
    `SELECT "id", "publicKey", "privateKey", "createdAt", "expiresAt", "alg", "crv"
     FROM "jwks" LIMIT 1`,
  );
  const existing = await select.first<Record<string, unknown>>();
  if (existing) {
    signingKeyRow ??= existing;
    return;
  }

  if (!signingKeyRow) {
    await getAuth(env).api.getJwks?.();
    signingKeyRow = (await select.first<Record<string, unknown>>()) ?? undefined;
    return;
  }

  await env.DB.prepare(
    `INSERT INTO "jwks" ("id", "publicKey", "privateKey", "createdAt", "expiresAt", "alg", "crv")
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      signingKeyRow.id,
      signingKeyRow.publicKey,
      signingKeyRow.privateKey,
      signingKeyRow.createdAt,
      signingKeyRow.expiresAt,
      signingKeyRow.alg,
      signingKeyRow.crv,
    )
    .run();
}

interface TestSession {
  cookie: string;
  userId: string;
  email: string;
}

/** Signs a fresh user up and returns their session cookie + user id + email. */
async function signUpUser(): Promise<TestSession> {
  const email = `test-${crypto.randomUUID()}@example.com`;
  const signUp = await SELF.fetch(`${AUTH_BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: env.BETTER_AUTH_URL,
    },
    body: JSON.stringify({
      name: "Test User",
      email,
      password: "correct-horse-battery",
    }),
  });
  expect(signUp.status).toBe(200);
  const body = await signUp.json<{ user: { id: string } }>();
  const cookie = (signUp.headers.get("set-cookie") ?? "").split(";")[0];
  expect(cookie).toContain("=");
  expect(body.user.id).toBeTruthy();

  return { cookie, userId: body.user.id, email };
}

/** Signs an existing account in and returns the session. */
async function signInUser(
  email: string,
  password: string,
): Promise<TestSession> {
  const response = await SELF.fetch(`${AUTH_BASE}/api/auth/sign-in/email`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: env.BETTER_AUTH_URL,
    },
    body: JSON.stringify({ email, password }),
  });
  expect(response.status).toBe(200);
  const body = await response.json<{ user: { id: string } }>();
  const cookie = (response.headers.get("set-cookie") ?? "").split(";")[0];
  expect(cookie).toContain("=");

  return { cookie, userId: body.user.id, email };
}

/**
 * Registers a client, then runs the authorization-code exchange with PKCE S256
 * for the given session and returns an access token for the /mcp resource.
 */
async function authorizeClient(cookie: string): Promise<string> {
  const resource = new URL("/mcp", env.BETTER_AUTH_URL).href;
  const redirectUri = "https://client.example/cb";

  const registration = await SELF.fetch(
    `${AUTH_BASE}/api/auth/oauth2/register`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        client_name: "Vitest Client",
        grant_types: ["authorization_code"],
      }),
    },
  );
  expect(registration.status).toBe(201);
  const client = await registration.json<{
    client_id: string;
    client_secret?: string;
  }>();

  const verifier =
    crypto.randomUUID().replaceAll("-", "") +
    crypto.randomUUID().replaceAll("-", "");
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

  const authorizeUrl = new URL(`${AUTH_BASE}/api/auth/oauth2/authorize`);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", client.client_id);
  authorizeUrl.searchParams.set("redirect_uri", redirectUri);
  authorizeUrl.searchParams.set("scope", "openid profile email");
  authorizeUrl.searchParams.set("state", "vitest");
  authorizeUrl.searchParams.set("code_challenge", challenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  authorizeUrl.searchParams.set("resource", resource);

  const authorize = await SELF.fetch(authorizeUrl, {
    redirect: "manual",
    headers: { Cookie: cookie },
  });
  expect(authorize.status).toBe(302);
  const location = authorize.headers.get("location") ?? "";
  let code = new URL(location, AUTH_BASE).searchParams.get("code");

  if (!code) {
    expect(location).toContain("/consent");
    const consentQuery = new URL(location, AUTH_BASE).search.slice(1);
    const consent = await SELF.fetch(
      `${AUTH_BASE}/api/auth/oauth2/consent`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: cookie,
          // Better Auth's CSRF check requires a trusted Origin on cookie-bearing POSTs.
          Origin: env.BETTER_AUTH_URL,
        },
        body: JSON.stringify({ accept: true, oauth_query: consentQuery }),
      },
    );
    expect(consent.status).toBe(200);
    const consentBody = await consent.json<{
      redirect: boolean;
      url: string;
    }>();
    expect(consentBody.redirect).toBe(true);
    code = new URL(consentBody.url).searchParams.get("code");
  }
  expect(code).toBeTruthy();

  const tokenHeaders: Record<string, string> = {
    "Content-Type": "application/x-www-form-urlencoded",
  };
  if (client.client_secret) {
    tokenHeaders.Authorization = `Basic ${btoa(
      `${client.client_id}:${client.client_secret}`,
    )}`;
  }
  const token = await SELF.fetch(`${AUTH_BASE}/api/auth/oauth2/token`, {
    method: "POST",
    headers: tokenHeaders,
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: code as string,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
    }),
  });
  expect(token.status).toBe(200);
  const tokenBody = await token.json<{ access_token: string }>();
  expect(tokenBody.access_token).toBeTruthy();
  return tokenBody.access_token;
}

/** Decodes a JWT payload without verifying it (verification already happened). */
function tokenClaims(token: string): Record<string, unknown> {
  const part = token.split(".")[1] ?? "";
  const padded =
    part.replaceAll("-", "+").replaceAll("_", "/") +
    "=".repeat((4 - (part.length % 4)) % 4);
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

/** Selects the company the session's next tokens should be scoped to. */
async function setActiveOrganization(
  session: TestSession,
  organizationId: string,
): Promise<void> {
  const response = await SELF.fetch(
    `${AUTH_BASE}/api/auth/organization/set-active`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: session.cookie,
        Origin: env.BETTER_AUTH_URL,
      },
      body: JSON.stringify({ organizationId }),
    },
  );
  expect(response.status).toBe(200);
}

const ADMIN_CLAIMS = () =>
  tokenClaims(HEADERS.Authorization.replace(/^Bearer\s+/i, ""));

let adminSession: TestSession;

beforeEach(async () => {
  await reset();
  // Isolated storage gives every test a fresh D1. Seed the Better Auth schema
  // and mint the access token inside the same stack: requireMcpAuth verifies
  // tokens against the JWKS that lives in that per-test database.
  await ensureAuthSchema();
  await ensureSigningKey();
  adminSession = await signUpUser();
  HEADERS.Authorization = `Bearer ${await authorizeClient(adminSession.cookie)}`;
});

describe("tool metadata", () => {
  it("advertises the tools with safety annotations and output schemas", async () => {
    const message = await callRpc(1, "tools/list", {});
    const tools = message.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual([
      "answer_business_question",
      "compare_designs",
      "create_note",
      "create_order",
      "create_sales_order",
      "delete_note",
      "describe_schema",
      "get_note",
      "get_sales_summary",
      "list_company_members",
      "list_notes",
      "list_orders",
    ]);

    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(
      byName.get("list_company_members")?.annotations?.readOnlyHint,
    ).toBe(true);
    expect(byName.get("describe_schema")?.annotations?.readOnlyHint).toBe(true);
    expect(
      byName.get("answer_business_question")?.annotations?.readOnlyHint,
    ).toBe(true);
    expect(byName.get("list_orders")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_sales_summary")?.annotations?.readOnlyHint).toBe(
      true,
    );
    expect(byName.get("compare_designs")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
    expect(byName.get("create_sales_order")?.annotations?.readOnlyHint).toBe(
      false,
    );
    expect(byName.get("create_sales_order")?.annotations?.destructiveHint).toBe(
      false,
    );
    expect(byName.get("create_order")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("create_order")?.annotations?.destructiveHint).toBe(
      false,
    );
    expect(byName.get("create_order")?.annotations?.idempotentHint).toBe(false);
    expect(byName.get("create_order")?.annotations?.openWorldHint).toBe(false);

    for (const name of [
      "list_notes",
      "get_note",
      "create_note",
      "delete_note",
      "list_company_members",
      "describe_schema",
      "answer_business_question",
      "list_orders",
      "get_sales_summary",
      "compare_designs",
      "create_sales_order",
      "create_order",
    ]) {
      expect(byName.get(name)?.outputSchema).toBeDefined();
    }
  });
});

describe("sales database tools", () => {
  it("describes the schema with keys and company-scoped row counts", async () => {
    const { result } = await callReadTool(70, "describe_schema", {});
    expect(result.isError, JSON.stringify(result.content)).toBeUndefined();

    const structured = result.structuredContent as {
      tables: Array<{
        name: string;
        row_count: number;
        primary_key: string[];
        foreign_keys: Array<{
          column: string;
          references: string;
          on_delete: string;
        }>;
        unique_keys: string[][];
      }>;
    };
    expect(structured.tables.map((table) => table.name)).toEqual([
      "customers",
      "categories",
      "products",
      "orders",
      "order_items",
    ]);

    const orders = structured.tables.find((table) => table.name === "orders");
    expect(orders?.row_count).toBe(0);
    expect(orders?.primary_key).toEqual(["org_id", "order_id"]);
    expect(orders?.foreign_keys).toContainEqual({
      column: "customer_id",
      references: "customers.customer_id",
      on_delete: "RESTRICT",
    });

    const orderItems = structured.tables.find(
      (table) => table.name === "order_items",
    );
    expect(orderItems?.primary_key).toEqual([
      "org_id",
      "order_id",
      "product_id",
    ]);
    expect(orderItems?.foreign_keys).toHaveLength(4);

    const customers = structured.tables.find(
      (table) => table.name === "customers",
    );
    expect(customers?.unique_keys).toEqual([["org_id", "email"]]);

    const single = await callReadTool(71, "describe_schema", { table: "orders" });
    const singleStructured = single.result.structuredContent as {
      tables: Array<{ name: string }>;
    };
    expect(singleStructured.tables.map((table) => table.name)).toEqual([
      "orders",
    ]);
  }, 30_000);

  it("answers a named question and rejects anything that is not one of the ten", async () => {
    const organizationId = ADMIN_CLAIMS().org_id as string;

    const { result } = await callReadTool(72, "answer_business_question", {
      question: "total_revenue",
    });
    expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
    const structured = result.structuredContent as {
      question: string;
      organization_id: string;
      row_count: number;
      rows: Array<Record<string, unknown>>;
    };
    expect(structured.question).toBe("total_revenue");
    expect(structured.organization_id).toBe(organizationId);
    expect(structured.row_count).toBe(1);
    expect(structured.rows[0]?.total_revenue).toBe(0);

    const notSql = await callTool(73, "answer_business_question", {
      question: "SELECT * FROM customers",
    });
    expect(notSql.result.isError).toBe(true);
    expect(notSql.result.content?.[0]?.text).toContain(
      "Input validation error",
    );
  }, 30_000);

  it("compares flat and normalized designs without leaking another company's import", async () => {
    const { result } = await callReadTool(74, "compare_designs", {
      question: "monthly_revenue",
    });
    expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
    const structured = result.structuredContent as {
      flat: { table: string; rows: unknown[] };
      normalized: { rows: unknown[] };
      differences: string[];
      anomalies: string[];
    };
    expect(structured.flat.table).toBe("staging.flat_sales");
    // Both designs are tenant-scoped: a fresh company has no flat import rows
    // and no normalized rows, so demo-company's legacy import stays hidden.
    expect(structured.flat.rows).toHaveLength(0);
    expect(structured.normalized.rows).toHaveLength(0);
    expect(structured.differences.length).toBeGreaterThan(0);
    expect(structured.anomalies.join(" ")).toContain("seed");
  }, 30_000);

  it("returns no flat product rows for a fresh company", async () => {
    const { result } = await callReadTool(75, "compare_designs", {
      question: "top_products",
    });
    expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
    const structured = result.structuredContent as {
      flat: { rows: Array<Record<string, unknown>> };
    };
    expect(structured.flat.rows).toHaveLength(0);
  }, 30_000);

  it("returns an empty page and zero totals for a fresh organization", async () => {
    const organizationId = ADMIN_CLAIMS().org_id as string;

    const page = await callReadTool(76, "list_orders", {});
    expect(
      page.result.isError,
      JSON.stringify(page.result.content),
    ).toBeUndefined();
    const pageStructured = page.result.structuredContent as {
      organization_id: string;
      orders: unknown[];
      has_more: boolean;
      next_cursor: string | null;
    };
    expect(pageStructured.organization_id).toBe(organizationId);
    expect(pageStructured.orders).toEqual([]);
    expect(pageStructured.has_more).toBe(false);
    expect(pageStructured.next_cursor).toBeNull();

    const summary = await callReadTool(77, "get_sales_summary", {
      groupBy: "month",
    });
    expect(
      summary.result.isError,
      JSON.stringify(summary.result.content),
    ).toBeUndefined();
    const summaryStructured = summary.result.structuredContent as {
      totals: { revenue: number; orders: number; units: number };
      rows: unknown[];
      row_count: number;
    };
    expect(summaryStructured.totals).toEqual({
      revenue: 0,
      orders: 0,
      units: 0,
    });
    expect(summaryStructured.rows).toEqual([]);
    expect(summaryStructured.row_count).toBe(0);

    const badCursor = await callTool(78, "list_orders", {
      cursor: "not-a-cursor",
    });
    expect(badCursor.result.isError).toBe(true);
    expect(badCursor.result.content?.[0]?.text).toContain("Invalid cursor");
  }, 30_000);
});

describe("Zod input schemas", () => {
  it("applies the default limit and rejects out-of-range limits", () => {
    const parsed = listNotesInput.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.limit).toBe(20);

    expect(listNotesInput.safeParse({ limit: 0 }).success).toBe(false);
    expect(listNotesInput.safeParse({ limit: 51 }).success).toBe(false);
    expect(listNotesInput.safeParse({ limit: 2.5 }).success).toBe(false);
  });

  it("validates list_orders and get_sales_summary arguments", () => {
    const page = listOrdersInput.safeParse({
      dateFrom: "2024-01-01",
      customer: "acme",
    });
    expect(page.success).toBe(true);
    if (page.success) expect(page.data.limit).toBe(10);

    expect(listOrdersInput.safeParse({ limit: 0 }).success).toBe(false);
    expect(listOrdersInput.safeParse({ limit: 51 }).success).toBe(false);
    expect(listOrdersInput.safeParse({ dateFrom: "01/01/2024" }).success).toBe(
      false,
    );
    expect(
      listOrdersInput.safeParse({ customer: "x", sql: "DROP TABLE orders" })
        .success,
    ).toBe(false);

    expect(getSalesSummaryInput.safeParse({ groupBy: "month" }).success).toBe(
      true,
    );
    expect(getSalesSummaryInput.safeParse({ groupBy: "region" }).success).toBe(
      false,
    );
    const summary = getSalesSummaryInput.safeParse({ groupBy: "product" });
    expect(summary.success).toBe(true);
    if (summary.success) expect(summary.data.limit).toBe(10);

    const customerId = "6f1c1a7e-2b8d-4f4f-9e6a-1d2c3b4a5e6f";
    const productId = "2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d";
    expect(
      createOrderInput.safeParse({
        customer_id: customerId,
        items: [{ product_id: productId, quantity: 2 }],
      }).success,
    ).toBe(true);
    expect(
      createOrderInput.safeParse({
        customer_id: "not-a-uuid",
        items: [{ product_id: productId, quantity: 1 }],
      }).success,
    ).toBe(false);
    expect(
      createOrderInput.safeParse({
        customer_id: customerId,
        items: [],
      }).success,
    ).toBe(false);
    expect(
      createOrderInput.safeParse({
        customer_id: customerId,
        items: [{ product_id: productId, quantity: 0 }],
      }).success,
    ).toBe(false);
    expect(
      createOrderInput.safeParse({
        customer_id: customerId,
        items: [{ product_id: productId, quantity: 1.5 }],
      }).success,
    ).toBe(false);
    expect(
      createOrderInput.safeParse({
        customer_id: customerId,
        items: [{ product_id: productId, quantity: 1, price: 0.01 }],
      }).success,
    ).toBe(false);
    expect(
      createOrderInput.safeParse({
        customer_id: customerId,
        items: [{ product_id: productId, quantity: 1 }],
        org_id: "demo-company",
      }).success,
    ).toBe(false);
  });

  it("rejects unknown fields", () => {
    expect(
      listNotesInput.safeParse({ account: "Karachi Foods", nonsense: true })
        .success,
    ).toBe(false);
    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "Called Ali",
        type: "call",
        extra: "x",
      }).success,
    ).toBe(false);
  });

  it("requires account and text and enforces string limits", () => {
    expect(createNoteInput.safeParse({ text: "x", type: "call" }).success).toBe(
      false,
    );
    expect(
      createNoteInput.safeParse({ account: "Karachi Foods", type: "call" })
        .success,
    ).toBe(false);
    expect(
      createNoteInput.safeParse({
        account: "a".repeat(81),
        text: "x",
        type: "call",
      }).success,
    ).toBe(false);
    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "a".repeat(1001),
        type: "call",
      }).success,
    ).toBe(false);
  });

  it("only accepts the closed type enum", () => {
    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "x",
        type: "email",
      }).success,
    ).toBe(false);
  });

  it("requires ISO dates and a follow-up date for follow-up notes", () => {
    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "x",
        type: "follow-up",
        followUpDate: "Friday",
      }).success,
    ).toBe(false);

    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "x",
        type: "follow-up",
      }).success,
    ).toBe(false);

    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "x",
        type: "follow-up",
        followUpDate: "2026-12-04",
      }).success,
    ).toBe(true);
  });

  it("requires UUID note IDs for get_note and delete_note", () => {
    expect(getNoteInput.safeParse({ noteId: "not-a-uuid" }).success).toBe(false);
    expect(deleteNoteInput.safeParse({ noteId: "123" }).success).toBe(false);
    expect(
      getNoteInput.safeParse({
        noteId: "3f2b8c1e-5d4a-4c2b-9e10-7a6f5d4c3b2a",
      }).success,
    ).toBe(true);
  });

  it("reports recoverable tool errors for invalid input", async () => {
    const { result } = await callTool(2, "create_note", { account: "Karachi Foods" });
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("Input validation error");
  });
});

describe("KV-backed notes lifecycle", () => {
  it("creates, gets, lists, and deletes a note", async () => {
    const created = await callTool(1, "create_note", {
      account: "Karachi Foods",
      text: "Called Ali; wants a price list on Friday.",
      type: "call",
    });
    expect(created.result.isError).toBeUndefined();
    const note = noteFrom(created.result);
    const noteId = note.noteId as string;
    expect(noteId).toMatch(/^[0-9a-f-]{36}$/);
    expect(note.account).toBe("Karachi Foods");
    expect(note.text).toBe("Called Ali; wants a price list on Friday.");

    const fetched = await callTool(2, "get_note", { noteId });
    expect(noteFrom(fetched.result).noteId).toBe(noteId);

    const listed = await callTool(3, "list_notes", {
      account: "Karachi Foods",
    });
    const listStructured = listed.result.structuredContent as {
      count: number;
      notes: Array<Record<string, unknown>>;
    };
    expect(listStructured.count).toBe(1);
    expect(listStructured.notes[0]?.noteId).toBe(noteId);
    expect(listed.result.content?.[0]?.text).toContain("Found 1 note");

    const deleted = await callTool(4, "delete_note", { noteId });
    const deletedStructured = deleted.result.structuredContent as {
      deleted: Record<string, unknown>;
    };
    expect(deletedStructured.deleted.noteId).toBe(noteId);
    expect(deletedStructured.deleted.text).toBe(
      "Called Ali; wants a price list on Friday.",
    );

    const missing = await callTool(5, "get_note", { noteId });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content?.[0]?.text).toContain("Call list_notes");
  });

  it("filters list_notes by keyword and returns newest first", async () => {
    await callTool(1, "create_note", {
      account: "Karachi Foods",
      text: "Wants a price list on Friday.",
      type: "call",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await callTool(2, "create_note", {
      account: "Karachi Foods",
      text: "Asked about delivery times.",
      type: "meeting",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await callTool(3, "create_note", {
      account: "Lahore Traders",
      text: "Price negotiation next week.",
      type: "meeting",
    });

    const price = await callTool(4, "list_notes", { keyword: "price" });
    const priceStructured = price.result.structuredContent as {
      count: number;
      notes: Array<Record<string, unknown>>;
    };
    expect(priceStructured.count).toBe(2);

    const account = await callTool(5, "list_notes", {
      account: "Karachi Foods",
    });
    const accountStructured = account.result.structuredContent as {
      notes: Array<Record<string, unknown>>;
    };
    expect(accountStructured.notes.map((n) => n.text)).toEqual([
      "Asked about delivery times.",
      "Wants a price list on Friday.",
    ]);
  });

  it("keeps follow-up dates and returns a recoverable error when deleting an unknown note", async () => {
    const created = await callTool(1, "create_note", {
      account: "Karachi Foods",
      text: "Follow up on the price list.",
      type: "follow-up",
      followUpDate: "2026-12-04",
    });
    expect(noteFrom(created.result).followUpDate).toBe("2026-12-04");

    const missing = await callTool(2, "delete_note", {
      noteId: "3f2b8c1e-5d4a-4c2b-9e10-7a6f5d4c3b2a",
    });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content?.[0]?.text).toContain("nothing was deleted");
  });
});

describe("stateless concurrency", () => {
  it("handles 20 concurrent create_note calls without mixing inputs", async () => {
    const inputs = Array.from({ length: 20 }, (_, index) => ({
      account: `Concurrent Account ${index + 1}`,
      text: `Note number ${index + 1} for account ${index + 1}.`,
      type: "call" as const,
    }));

    const responses = await Promise.all(
      inputs.map((input, index) => callTool(index + 1, "create_note", input)),
    );

    const ids = new Set<string>();
    responses.forEach((response, index) => {
      expect(response.id).toBe(index + 1);
      const note = noteFrom(response.result);
      expect(note.account).toBe(inputs[index].account);
      expect(note.text).toBe(inputs[index].text);
      ids.add(note.noteId as string);
    });
    expect(ids.size).toBe(20);

    const reads = await Promise.all(
      [...ids].map((noteId, index) => callTool(100 + index, "get_note", { noteId })),
    );
    reads.forEach((response) => {
      expect(response.result.isError).toBeUndefined();
      expect(response.result.structuredContent).toBeDefined();
    });
  });
});

describe("resources", () => {
  it("advertises the note://{id} resource template", async () => {
    const message = await callRpc(1, "resources/templates/list", {});
    const templates = message.result?.resourceTemplates ?? [];
    expect(templates.map((template) => template.uriTemplate)).toContain(
      "note://{id}",
    );
  });

  it("lists a created note as a resource and reads its text back", async () => {
    const created = await callTool(1, "create_note", {
      account: "Karachi Foods",
      text: "Called Ali; wants a price list on Friday.",
      type: "call",
    });
    const noteId = noteFrom(created.result).noteId as string;

    const listed = await callRpc(2, "resources/list", {});
    const resources = listed.result?.resources ?? [];
    const resource = resources.find(
      (candidate) => candidate.uri === `note://${noteId}`,
    );
    expect(resource).toBeDefined();
    expect(resource?.name).toBe(noteId);
    expect(resource?.title).toContain("Karachi Foods");
    expect(resource?.mimeType).toBe("text/plain");

    const read = await callRpc(3, "resources/read", {
      uri: `note://${noteId}`,
    });
    const direct = read.result as unknown as {
      contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
    };
    expect(direct.contents).toHaveLength(1);
    expect(direct.contents?.[0]?.uri).toBe(`note://${noteId}`);
    expect(direct.contents?.[0]?.mimeType).toBe("text/plain");
    expect(direct.contents?.[0]?.text).toBe(
      "Called Ali; wants a price list on Friday.",
    );
  });

  it("answers -32602 when reading a note resource that does not exist", async () => {
    const response = await SELF.fetch(ENDPOINT, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "note://3f2b8c1e-5d4a-4c2b-9e10-7a6f5d4c3b2a" },
      }),
    });

    const messages = parseMessages(
      await response.text(),
      response.headers.get("content-type") ?? "",
    );
    const error = messages.find((candidate) => candidate.error !== undefined);
    expect(error?.error?.code).toBe(-32602);
  });
});

describe("summarize_notes prompt", () => {
  it("advertises the prompt with an optional tag argument", async () => {
    const message = await callRpc(1, "prompts/list", {});
    const prompts = message.result?.prompts ?? [];
    const prompt = prompts.find((candidate) => candidate.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.description).toBeTruthy();

    const tag = prompt?.arguments?.find((argument) => argument.name === "tag");
    expect(tag).toBeDefined();
    expect(tag?.required).toBe(false);
  });

  it("returns messages that direct the model to the notes tools and resources", async () => {
    const message = await callRpc(2, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "price list" },
    });

    const messages = message.result?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");

    const text = messages[0]?.content.text ?? "";
    expect(text).toContain('tagged "price list"');
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://{noteId}");
    expect(text).toContain("resources/read");
  });

  it("omits the tag clause when no argument is supplied", async () => {
    const message = await callRpc(3, "prompts/get", {
      name: "summarize_notes",
    });

    const text = message.result?.messages?.[0]?.content.text ?? "";
    expect(text).not.toContain('tagged "');
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{noteId}");
  });
});

/**
 * Reads one `event: message` SSE frame (data line) from a stream, skipping
 * keepalive comment frames. The buffer lives on the reader so bytes that
 * arrive together are not lost between frames.
 */
class SseFrameReader {
  private buffer = "";

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async next(): Promise<JsonRpcMessage> {
    const decoder = new TextDecoder();
    for (;;) {
      const separator = this.buffer.indexOf("\n\n");
      if (separator !== -1) {
        const frame = this.buffer.slice(0, separator);
        this.buffer = this.buffer.slice(separator + 2);
        const dataLine = frame
          .split(/\r?\n/)
          .find((line) => line.startsWith("data:"));
        if (dataLine !== undefined) {
          return JSON.parse(dataLine.slice(5).replace(/^ /, "")) as JsonRpcMessage;
        }
        continue;
      }

      const { done, value } = await this.reader.read();
      if (done) {
        throw new Error("SSE stream closed before the expected frame arrived");
      }
      this.buffer += decoder.decode(value, { stream: true });
    }
  }
}

describe("connector-friendly requests", () => {
  const initializeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "connector-probe", version: "1.0" },
    },
  });

  it("accepts initialize POSTed to the bare worker root (no /mcp path)", async () => {
    const response = await SELF.fetch("https://example.com/", {
      method: "POST",
      headers: HEADERS,
      body: initializeBody,
    });

    expect(response.status).toBe(200);
    const messages = parseMessages(
      await response.text(),
      response.headers.get("content-type") ?? "",
    );
    const result = messages.find((candidate) => candidate.result !== undefined);
    expect(result?.result).toBeDefined();
  });

  it("normalizes an Accept header that lacks text/event-stream", async () => {
    const response = await SELF.fetch(ENDPOINT, {
      method: "POST",
      headers: { ...HEADERS, Accept: "application/json" },
      body: initializeBody,
    });

    expect(response.status).toBe(200);
    const messages = parseMessages(
      await response.text(),
      response.headers.get("content-type") ?? "",
    );
    const result = messages.find((candidate) => candidate.result !== undefined);
    expect(result?.result).toBeDefined();
  });

  it("still 404s unknown paths", async () => {
    const response = await SELF.fetch("https://example.com/other", {
      method: "POST",
      headers: HEADERS,
      body: initializeBody,
    });
    expect(response.status).toBe(404);
  });
});

describe("list-changed notifications", () => {
  it("delivers resources/list_changed to an open subscriptions/listen stream when a note is created", async () => {
    // Both exchanges run through the Worker's shared handler directly instead
    // of `SELF.fetch`: vitest-pool-workers gives every fetch its own workerd
    // I/O context, and a stream opened by one request cannot be written to
    // from another in that harness. Real `wrangler dev` serves both requests
    // from one isolate and delivers the notification — the two-curl demo
    // verifies that path end to end.
    const handler = getHandler(env);
    const claims = ADMIN_CLAIMS();
    const authInfo = {
      token: HEADERS.Authorization.replace(/^Bearer\s+/i, ""),
      clientId: "vitest-client",
      scopes: [],
      extra: {
        requestContext: {
          userId: claims.sub as string,
          organizationId: claims.org_id as string,
          role: "admin",
        },
      },
    };

    const listenResponse = await handler.fetch(
      new Request(ENDPOINT, {
        method: "POST",
        headers: {
          ...MODERN_HEADERS,
          // SEP-2243: modern requests must carry `Mcp-Method` (and `Mcp-Name`
          // for name-bearing methods) mirroring the body.
          "Mcp-Method": "subscriptions/listen",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 900,
          method: "subscriptions/listen",
          params: {
            _meta: ENVELOPE,
            notifications: { resourcesListChanged: true },
          },
        }),
      }),
      { authInfo },
    );

    expect(listenResponse.status).toBe(200);
    expect(listenResponse.headers.get("content-type")).toContain(
      "text/event-stream",
    );

    const reader = listenResponse.body!.getReader();
    const frames = new SseFrameReader(reader);
    try {
      const ack = await frames.next();
      expect(ack.method).toBe("notifications/subscriptions/acknowledged");
      expect(
        (ack.params as { notifications: Record<string, unknown> }).notifications
          .resourcesListChanged,
      ).toBe(true);

      const createResponse = await handler.fetch(
        new Request(ENDPOINT, {
          method: "POST",
          headers: HEADERS,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 901,
            method: "tools/call",
            params: {
              name: "create_note",
              arguments: {
                account: "Karachi Foods",
                text: "Notified about this note.",
                type: "call",
              },
            },
          }),
        }),
        { authInfo },
      );
      const createMessage = parseMessages(
        await createResponse.text(),
        createResponse.headers.get("content-type") ?? "",
      ).find((candidate) => candidate.result !== undefined);
      expect(createMessage?.error).toBeUndefined();

      const notification = await frames.next();
      expect(notification.method).toBe("notifications/resources/list_changed");
      const notificationParams = notification.params as {
        _meta?: Record<string, unknown>;
      };
      expect(
        notificationParams._meta?.["io.modelcontextprotocol/subscriptionId"],
      ).toBe(900);
    } finally {
      await reader.cancel();
    }
  }, 15000);
});

async function requestEmployeeAccess(input: {
  name: string;
  email: string;
  password: string;
  adminEmail: string;
}): Promise<Response> {
  return SELF.fetch(`${AUTH_BASE}/request-access`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: env.BETTER_AUTH_URL,
    },
    body: JSON.stringify(input),
  });
}

async function approvalToken(email: string): Promise<string> {
  const row = await env.DB.prepare(
    `SELECT "token" FROM "accessRequest" WHERE lower("email") = lower(?) LIMIT 1`,
  )
    .bind(email)
    .first<{ token: string }>();
  expect(row?.token).toBeTruthy();
  return row!.token;
}

async function decideApproval(
  token: string,
  decision: "approve" | "reject",
): Promise<Response> {
  return SELF.fetch(`${AUTH_BASE}/approve`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: env.BETTER_AUTH_URL,
    },
    body: JSON.stringify({ token, decision }),
  });
}

const EMPLOYEE_PASSWORD = "employee-password-1";

describe("employee access requests", () => {
  const initializeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "employee-probe", version: "0" },
    },
  });

  it("holds an employee in the admin's company as pending until approved", async () => {
    const email = `employee-${crypto.randomUUID()}@example.com`;
    const request = await requestEmployeeAccess({
      name: "Employee One",
      email,
      password: EMPLOYEE_PASSWORD,
      adminEmail: adminSession.email,
    });
    expect(request.status).toBe(200);
    const requestBody = await request.json<{ message: string }>();
    expect(requestBody.message).toContain(adminSession.email);

    // The employee joins the admin's company (no personal company of their own).
    const memberships = await env.DB.prepare(
      `SELECT m."organizationId" AS organizationId, m."role" AS role
       FROM "member" m JOIN "user" u ON u."id" = m."userId"
       WHERE lower(u."email") = lower(?)`,
    )
      .bind(email)
      .all<{ organizationId: string; role: string }>();
    expect(memberships.results).toHaveLength(1);
    expect(memberships.results[0]?.organizationId).toBe(
      ADMIN_CLAIMS().org_id as string,
    );
    expect(memberships.results[0]?.role).toBe("member");

    // Signed in and holding a real token, they are still refused while pending.
    const employee = await signInUser(email, EMPLOYEE_PASSWORD);
    const employeeToken = await authorizeClient(employee.cookie);
    expect(tokenClaims(employeeToken).org_id).toBe(
      ADMIN_CLAIMS().org_id as string,
    );
    const employeeHeaders = {
      ...HEADERS,
      Authorization: `Bearer ${employeeToken}`,
    };

    const pending = await SELF.fetch(ENDPOINT, {
      method: "POST",
      headers: employeeHeaders,
      body: initializeBody,
    });
    expect(pending.status).toBe(403);
    expect(await pending.text()).toContain("awaiting approval");

    // The admin opens the emailed link and approves.
    const token = await approvalToken(email);
    const page = await SELF.fetch(`${AUTH_BASE}/approve?token=${token}`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(email);

    const approve = await decideApproval(token, "approve");
    expect(approve.status).toBe(200);
    expect(await approve.json<{ status: string }>()).toEqual({
      ok: true,
      status: "approved",
    });

    // The link is single-use.
    expect((await decideApproval(token, "approve")).status).toBe(409);

    // The same token now works because the gate is checked per request.
    const created = await callRpc(
      40,
      "tools/call",
      {
        name: "create_note",
        arguments: {
          account: "Admin Co",
          text: "Approved employee note.",
          type: "call",
        },
      },
      employeeHeaders,
    );
    expect(created.result?.structuredContent).toBeDefined();

    // Employees remain non-admins: the admin tool is forbidden...
    const forbidden = await callRpc(
      41,
      "tools/call",
      { name: "list_company_members", arguments: {} },
      employeeHeaders,
    );
    expect(forbidden.result?.isError).toBe(true);
    expect(forbidden.result?.content?.[0]?.text).toContain("403");

    // ...and the note stays in the employee's own scope, not the admin's.
    const adminList = await callTool(42, "list_notes", {});
    expect(
      (adminList.result.structuredContent as { count: number }).count,
    ).toBe(0);
  });

  it("rejects requests that name an admin who does not exist", async () => {
    const response = await requestEmployeeAccess({
      name: "Lost Employee",
      email: `employee-${crypto.randomUUID()}@example.com`,
      password: EMPLOYEE_PASSWORD,
      adminEmail: "nobody@example.com",
    });
    expect(response.status).toBe(400);
    expect(await response.text()).toContain("admin");
  });

  it("keeps a rejected employee blocked even with a valid token", async () => {
    const email = `employee-${crypto.randomUUID()}@example.com`;
    const request = await requestEmployeeAccess({
      name: "Rejected Employee",
      email,
      password: EMPLOYEE_PASSWORD,
      adminEmail: adminSession.email,
    });
    expect(request.status).toBe(200);

    const token = await approvalToken(email);
    const reject = await decideApproval(token, "reject");
    expect(reject.status).toBe(200);

    const employee = await signInUser(email, EMPLOYEE_PASSWORD);
    const employeeToken = await authorizeClient(employee.cookie);
    const response = await SELF.fetch(ENDPOINT, {
      method: "POST",
      headers: { ...HEADERS, Authorization: `Bearer ${employeeToken}` },
      body: initializeBody,
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("rejected");
  });
});

describe("authorization scope", () => {
  it("keeps one user's notes out of another user's tools and resources", async () => {
    const created = await callTool(10, "create_note", {
      account: "Karachi Foods",
      text: "Secret: special pricing for Ali.",
      type: "call",
    });
    const noteId = noteFrom(created.result).noteId as string;

    const other = await signUpUser();
    const otherToken = await authorizeClient(other.cookie);
    const otherHeaders = {
      ...HEADERS,
      Authorization: `Bearer ${otherToken}`,
    };

    // The other user's token must not read the note by ID...
    const got = await callRpc(
      11,
      "tools/call",
      { name: "get_note", arguments: { noteId } },
      otherHeaders,
    );
    expect(got.result?.isError).toBe(true);
    expect(got.result?.content?.[0]?.text).toContain("No note");

    // ...or find it through a list...
    const listed = await callRpc(
      12,
      "tools/call",
      { name: "list_notes", arguments: {} },
      otherHeaders,
    );
    expect(
      (listed.result?.structuredContent as { count: number }).count,
    ).toBe(0);

    // ...or read it through the resource URI.
    const read = await callRpc(
      13,
      "resources/read",
      { uri: `note://${noteId}` },
      otherHeaders,
    );
    expect(read.error?.code).toBe(-32602);
  });

  it("lets an admin list company members and blocks a member", async () => {
    const claims = ADMIN_CLAIMS();
    const organizationId = claims.org_id as string;
    expect(organizationId).toBeTruthy();

    const adminView = await callTool(20, "list_company_members", {});
    expect(adminView.result.isError).toBeUndefined();
    const adminMembers = (
      adminView.result.structuredContent as {
        members: Array<{ userId: string; role: string }>;
      }
    ).members;
    expect(
      adminMembers.some(
        (member) =>
          member.userId === (claims.sub as string) && member.role === "admin",
      ),
    ).toBe(true);

    // Put a second user in the admin's company as a plain member, switch their
    // session to that company, and mint a token through the real flow.
    const member = await signUpUser();
    await env.DB.prepare(
      `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(
        crypto.randomUUID(),
        organizationId,
        member.userId,
        "member",
        new Date().toISOString(),
      )
      .run();
    await setActiveOrganization(member, organizationId);

    const memberToken = await authorizeClient(member.cookie);
    expect(tokenClaims(memberToken).org_id).toBe(organizationId);
    const memberHeaders = {
      ...HEADERS,
      Authorization: `Bearer ${memberToken}`,
    };

    const denied = await callRpc(
      21,
      "tools/call",
      { name: "list_company_members", arguments: {} },
      memberHeaders,
    );
    expect(denied.result?.isError).toBe(true);
    expect(denied.result?.content?.[0]?.text).toContain("403");
    expect(denied.result?.content?.[0]?.text).toContain("admin");

    const adminAgain = await callTool(22, "list_company_members", {});
    const memberIds = (
      adminAgain.result.structuredContent as {
        members: Array<{ userId: string }>;
      }
    ).members.map((candidate) => candidate.userId);
    expect(memberIds).toContain(member.userId);
  });
});

describe("authentication", () => {
  const initializeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "anonymous-probe", version: "0" },
    },
  });

  it("rejects MCP requests without a bearer token using an RFC 9728 challenge", async () => {
    const anonymousHeaders = { ...HEADERS };
    delete anonymousHeaders.Authorization;

    const response = await SELF.fetch(ENDPOINT, {
      method: "POST",
      headers: anonymousHeaders,
      body: initializeBody,
    });

    expect(response.status).toBe(401);
    const challenge = response.headers.get("www-authenticate") ?? "";
    expect(challenge).toContain("Bearer");
    expect(challenge).toContain("resource_metadata=");
    expect(challenge).toContain("/.well-known/oauth-protected-resource");
  });

  it("rejects a forged bearer token", async () => {
    const response = await SELF.fetch(ENDPOINT, {
      method: "POST",
      headers: { ...HEADERS, Authorization: "Bearer not-a-real-token" },
      body: initializeBody,
    });

    expect(response.status).toBe(401);
  });

  it("answers CORS preflights without credentials", async () => {
    const response = await SELF.fetch(ENDPOINT, {
      method: "OPTIONS",
      headers: {
        Origin: "https://chatgpt.com",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });

    expect(response.status).toBeLessThan(400);
    expect(response.headers.get("access-control-allow-origin")).toBeTruthy();
  });
});

