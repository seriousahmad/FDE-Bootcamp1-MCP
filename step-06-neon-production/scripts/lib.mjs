// Shared helpers for the Node-side database scripts (migrate, demo).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Minimal parser for Cloudflare's .dev.vars (KEY=VALUE, `#`/`//` comments). */
export async function loadDevVars() {
  let text;
  try {
    text = await readFile(path.join(projectRoot, ".dev.vars"), "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) {
      continue;
    }
    const equals = trimmed.indexOf("=");
    if (equals === -1) continue;
    const key = trimmed.slice(0, equals).trim();
    let value = trimmed.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key !== "" && !(key in process.env)) process.env[key] = value;
  }
}

/**
 * Run `fn` in a transaction whose tenant setting is `organizationId`, using the
 * same `app.tenant_id` GUC and transaction-local `set_config(..., true)` as the
 * Worker's `forTenant` helper. Returns the callback's result after COMMIT.
 */
export async function withTenantTransaction(client, organizationId, fn) {
  await client.query("BEGIN");
  try {
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      organizationId,
    ]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

/**
 * Resolve the Neon connection string for ADMIN scripts (migrate, seed, demo,
 * export). These need an owner-level role: they create schema objects and write
 * rows for arbitrary orgs, so they run as `neondb_owner` (which bypasses RLS).
 * The Worker's runtime connection (`NEON_DATABASE_URL`) is the least-privilege
 * `app_connector` role and must not be used here.
 */
export async function connectionString() {
  await loadDevVars();
  const value =
    process.env.NEON_OWNER_DATABASE_URL ??
    process.env.NEON_DATABASE_URL ??
    process.env.DATABASE_URL;
  if (!value) {
    throw new Error(
      "NEON_OWNER_DATABASE_URL is not set. Set it in your shell or in .dev.vars.",
    );
  }
  return value;
}
