// Bindings for the Mr. Stockroom notes MCP server.
declare namespace Cloudflare {
  interface Env {
    /** Workers KV namespace that stores account notes. */
    NOTES: KVNamespace;
    /**
     * Neon Postgres connection string for the business (sales) data.
     * Set in production with `wrangler secret put NEON_DATABASE_URL` and for
     * local runs in `.dev.vars`. In step 6 this is replaced by a Hyperdrive
     * connection string.
     */
    NEON_DATABASE_URL: string;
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
