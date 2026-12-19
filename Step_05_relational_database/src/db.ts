import { Client, type QueryResult, type QueryResultRow } from "pg";

/**
 * Neon Postgres connection layer for the Worker's business (sales) data.
 *
 * The auth tables stay in D1 (`env.DB`); this module talks to Neon only.
 * In step 6 the connection string will point at a Hyperdrive binding instead
 * of straight at Neon, but the code below does not change: `pg` is the driver
 * Neon recommends with Hyperdrive, and Hyperdrive speaks the Postgres protocol.
 */

/**
 * Build a pg Client connected with the Worker's Neon connection string and
 * attach an `error` listener.
 *
 * A pg Client is an EventEmitter. If the socket drops while idle (Neon closes
 * it, a network blip, a bad TLS handshake) pg emits `'error'`; with no listener
 * that event is unhandled and takes the whole request down. Attaching the
 * listener here means every Client we ever create logs the drop instead of
 * crashing, and the surrounding try/finally still closes cleanly.
 */
export function createDbClient(env: Env): Client {
  const client = new Client({ connectionString: env.NEON_DATABASE_URL });
  client.on("error", (error) => {
    console.error("Neon Postgres client error (connection dropped):", error);
  });
  return client;
}

/**
 * Run `fn` with a fresh, connected Client and always close it afterwards.
 * Use this when a request needs several statements on one connection.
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
