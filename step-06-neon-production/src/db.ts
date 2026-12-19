import { Client, type QueryResult, type QueryResultRow } from "pg";

/**
 * Neon Postgres connection layer for the Worker's business (sales) data.
 *
 * The auth tables stay in D1 (`env.DB`); this module talks to Neon only.
 *
 * Production connects through Hyperdrive (`env.HYPERDRIVE.connectionString`),
 * which pools connections near the database. Query caching is disabled on that
 * Hyperdrive config, because cached results would be keyed only by SQL text and
 * parameters and could serve one company's rows to another under row-level
 * security. Hyperdrive connects as the least-privilege `app_connector` role,
 * which has no BYPASSRLS, so the row-level security policies on the business
 * tables are enforced by Postgres itself — a missing `WHERE org_id = ...`
 * cannot leak another company's rows.
 *
 * Local development and Vitest fall back to the direct `NEON_DATABASE_URL`
 * connection string from `.dev.vars` (also the `app_connector` role), because
 * the Hyperdrive binding is only reachable in a deployed Worker.
 */

/**
 * The connection string to use for this request.
 *
 * `NEON_DATABASE_URL` (local dev / tests) wins when present so `wrangler dev`
 * and Vitest work without a local Hyperdrive emulator. Production does not set
 * it, so it resolves to the Hyperdrive binding.
 */
function connectionString(env: Env): string {
  if (env.NEON_DATABASE_URL) return env.NEON_DATABASE_URL;
  return env.HYPERDRIVE.connectionString;
}

/**
 * Build a pg Client connected with the Worker's resolved connection string and
 * attach an `error` listener.
 *
 * A pg Client is an EventEmitter. If the socket drops while idle (Neon closes
 * it, a network blip, a bad TLS handshake) pg emits `'error'`; with no listener
 * that event is unhandled and takes the whole request down. Attaching the
 * listener here means every Client we ever create logs the drop instead of
 * crashing, and the surrounding try/finally still closes cleanly.
 *
 * The log line deliberately carries no error text, SQL, or connection string:
 * pg errors can echo row values or query fragments.
 */
export function createDbClient(env: Env): Client {
  const client = new Client({ connectionString: connectionString(env) });
  client.on("error", () => {
    console.error(
      JSON.stringify({
        event: "neon_client_error",
        outcome: "connection_error",
        at: new Date().toISOString(),
      }),
    );
  });
  return client;
}

/**
 * Run `fn` with a fresh, connected Client and always close it afterwards.
 * Use this when a request needs several statements on one connection.
 *
 * Note: this does NOT set the tenant GUC, so it is only safe for code that runs
 * as a role allowed to bypass row-level security (migrations, seeds). Request
 * handlers must use `forTenant`.
 */
export async function withDbClient<T>(
  env: Env,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = createDbClient(env);
  try {
    await client.connect();
    return await fn(client);
  } finally {
    // end() can itself reject on an already-broken socket; swallow that so the
    // real error (if any) is the one that propagates.
    await client.end().catch(() => {});
  }
}

export interface TenantContext {
  readonly organizationId: string;
}

/**
 * The ONE place in the Worker that sets the tenant for a transaction.
 *
 * Every statement runs under Postgres row-level security. The policies compare
 * `org_id` against `current_setting('app.tenant_id')`, which we set here with
 * `set_config(..., true)` — the `true` makes it transaction-local, so it is
 * automatically cleared on COMMIT/ROLLBACK. That matters because Hyperdrive
 * pools physical connections: a session-level setting would leak into the next
 * request that borrows the same connection. Transaction-local never does.
 *
 * The `organizationId` comes from the verified access token (via
 * `RequestContext`), never from tool arguments, so a caller cannot select
 * another company's rows.
 */
export async function forTenant<T>(
  env: Env,
  context: TenantContext,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  const client = createDbClient(env);
  try {
    await client.connect();
    await client.query("BEGIN");
    // Parameterized so the org id is passed as data, never interpolated.
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      context.organizationId,
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Log a failed tool call without any row data, SQL, input values, or error
 * message. PostgreSQL error messages can contain column values (for example a
 * duplicate-key detail), so only the tool, company id, outcome, time and a
 * SQLSTATE-shaped code are safe to keep.
 */
export function logToolFailure(
  tool: string,
  organizationId: string,
  error: unknown,
): void {
  let code: string | null = null;
  if (typeof error === "object" && error !== null && "code" in error) {
    const candidate = (error as { code?: unknown }).code;
    if (typeof candidate === "string" && /^[0-9A-Z]{5}$/u.test(candidate)) {
      code = candidate;
    }
  }
  console.error(
    JSON.stringify({
      event: "tool_call",
      tool,
      org_id: organizationId,
      outcome: "error",
      error_code: code,
      at: new Date().toISOString(),
    }),
  );
}

/** Run one parameterized statement on its own short-lived connection. */
export async function query<T extends QueryResultRow = QueryResultRow>(
  env: Env,
  text: string,
  values: readonly unknown[] = [],
): Promise<QueryResult<T>> {
  return withDbClient(env, (client) =>
    client.query<T>(text, values as unknown[]),
  );
}
