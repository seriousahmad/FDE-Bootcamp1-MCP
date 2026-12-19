import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

/**
 * Deployed Worker configuration for `cf deploy`.
 *
 * `wrangler.jsonc` stays in the repo because Vitest (`@cloudflare/vitest-pool-workers`)
 * and `wrangler dev` read it, but the production binding values live here.
 *
 * HYPERDRIVE points at the Hyperdrive config that fronts the production Neon
 * branch. Its origin is the least-privilege `app_connector` role and query
 * caching is disabled, so row-level security sees every query and cached rows
 * can never cross tenants. Locally, `dev.connectionString` comes from the
 * gitignored `.dev.vars` so tests hit the dev database directly.
 */
export default defineConfig({
  worker: {
    name: "learn-mcp-step-06",
    entrypoint,
    compatibilityDate: "2026-08-04",
    compatibilityFlags: ["nodejs_compat"],
    env: {
      BETTER_AUTH_URL: bindings.text(
        "https://learn-mcp-step-06.448631.workers.dev",
      ),
      BETTER_AUTH_SECRET: bindings.secret(),
      NOTES: bindings.kv({ id: "89f1e67cef214aca91395fd9c734e992" }),
      DB: bindings.d1({ id: "9adc498f-df94-414f-8641-b8b9799e44ab" }),
      HYPERDRIVE: bindings.hyperdrive({
        // Caching is disabled on this config so tenant-scoped RLS queries are
        // never served cross-tenant from Hyperdrive's result cache.
        id: "ea7676aee07440398f77f1d5f0c17b0c",
        dev: {
          connectionString:
            process.env
              .CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE,
        },
      }),
    },
  },
});
