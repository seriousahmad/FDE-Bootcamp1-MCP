// Bindings for the Mr. Stockroom notes MCP server.
declare namespace Cloudflare {
  interface Env {
    /** Workers KV namespace that stores account notes. */
    NOTES: KVNamespace;
    /**
     * Hyperdrive binding in front of the Neon Postgres database. This is the
     * production path: it connects as the least-privilege `app_connector` role
     * with caching disabled, so row-level security applies. The deployed
     * binding is declared in `cloudflare.config.ts`; `wrangler.jsonc` keeps a
     * copy for `wrangler dev` / Vitest, which need
     * `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`.
     */
    HYPERDRIVE: Hyperdrive;
    /**
     * Direct Neon Postgres connection string for local development and tests.
     * This is the fallback used when the Hyperdrive binding is not reachable
     * (see `src/db.ts`). It is NOT set in production; production uses
     * `HYPERDRIVE`. In `.dev.vars` it points at the least-privilege
     * `app_connector` role so local runs also exercise row-level security.
     */
    NEON_DATABASE_URL?: string;
    /** D1 database Better Auth stores users, sessions, OAuth clients, and organizations in. */
    DB: D1Database;
    /** Secret Better Auth uses to sign tokens and encrypt cookies (32+ random hex chars). */
    BETTER_AUTH_SECRET: string;
    /** Public origin of this Worker (e.g. "http://localhost:8787" in dev, "https://<worker>.workers.dev" in prod). No trailing path. */
    BETTER_AUTH_URL: string;
    /** Set to "true" to expose the deliberately bad `manage_notes` tool for comparison. */
    ENABLE_BAD_TOOL?: string;
    /** Optional Resend API key; when unset, approval emails are logged instead. */
    RESEND_API_KEY?: string;
    /** Optional From address for approval emails (defaults to Resend's onboarding sender). */
    APPROVAL_EMAIL_FROM?: string;
  }
}

interface Env extends Cloudflare.Env {}
