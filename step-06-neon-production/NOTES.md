# Step 06 — Production tenant isolation notes

## Live Worker

- MCP endpoint: `https://learn-mcp-step-06.448631.workers.dev/mcp`
- OAuth/approval pages are served by the same Worker (`/sign-in`, `/consent`, `/request-access`, `/approve`, `/api/auth/*`).
- Requests are authenticated with OAuth 2.1 via Better Auth. An unauthenticated `POST /mcp` returns `401 Unauthorized` with
  `WWW-Authenticate: Bearer resource_metadata="https://learn-mcp-step-06.448631.workers.dev/.well-known/oauth-protected-resource/mcp"`.
- Production is backed by the Neon project `cool-thunder-06803837` (branch `br-empty-wave-bdwfuzog`). The Worker connects through the Hyperdrive binding as the least-privilege `app_connector` role; the database does not receive a raw connection string from the caller.
- Latest deployment verified: Worker version `2f6ccb8f-740f-41cd-b38a-f74eca776d63` (production migrations 001–008 confirmed already applied before redeploy).
- Post-deploy production connector sanity check: with no tenant set, `SELECT count(*) FROM orders` returns `0`; inside a `demo-company` transaction it returns 47 orders and 51 `staging.flat_sales` rows.
- Migration 008 is a database-only policy/grant tightening; no Worker source changed after the deployment above.
- Production auth incident (2026-12-16): Claude.ai connector retries returned `500` at `/api/auth/oauth2/token` with `BetterAuthError: Failed to decrypt private key` because the stored `jwks` row had been created under a previous `BETTER_AUTH_SECRET`. Deleting the stale `jwks` row let Better Auth auto-mint a new Ed25519 signing key under the current secret (new `kid` `qtIrzw8shHl8cPkNeDCU7WpeXdNny4gQ`). Verified after fix: token exchange returns a signed access token with the `org_id` claim, `initialize` succeeds, and `tools/list` returns all 12 tools. If the auth secret is rotated in future, clear `jwks` so the signing key is regenerated.

## Tenant isolation design

- Tenant identity is the Better Auth **organization id** carried on the verified MCP token (`RequestContext.organizationId`).
- Every business-data query runs inside `forTenant(env, context, fn)` in `src/db.ts`. It opens a transaction, calls
  `set_config('app.tenant_id', $1, true)`, executes the callback, and commits or rolls back. The setting is transaction-local, so pooled connections cannot leak it to the next request.
- Seven tenant-bearing tables have RLS enabled and forced, with a `tenant_isolation` policy for
  `ALL` applying to **every role** (no `TO` clause; PostgreSQL records roles as `{public}`) using `USING` and `WITH CHECK`:
  - `public.customers`
  - `public.categories`
  - `public.products`
  - `public.orders`
  - `public.order_items`
  - `staging.flat_sales`
  - `staging.sales_1nf`
- The policy predicate is `org_id = current_setting('app.tenant_id', true)`. With no tenant set the setting is `NULL`, so connector queries see zero rows.
- `staging.flat_sales` and `staging.sales_1nf` were backfilled with `org_id = 'demo-company'` and defaulted to it by migration 006. The raw legacy import belongs only to demo-company, so `compare_designs` shows zero flat rows to a different/fresh company.
- Defense in depth: application queries also name `org_id = $1` explicitly. RLS is the backstop, not the only filter. The `query-check` test exists specifically to catch a forgotten explicit filter that RLS would silently mask for the connector.
- Role guarantees for `app_connector`: not superuser, `NOBYPASSRLS`, `connlimit = 20`, no `CREATE` on `public`, and no `TRUNCATE` on any table. Neither `app_connector` nor the table owner (nor `PUBLIC`) may `TRUNCATE` existing tables; migration 008 also removes `TRUNCATE` from the owner's global default table ACL for future tables. Privileges on views/materialized views, executable functions, and the default function ACL are checked in `db-roles`.
- `create_order` validates strict input, de-duplicates product ids, resolves customer/product inside the tenant transaction, inserts `orders` plus `order_items` atomically, and copies the current catalog price into `order_items.unit_price`. Unknown customer/product replies are identical for every company so not-found errors do not reveal another company's ids.
- Logs and errors: `logToolFailure` in `src/db.ts` records only the tool, organization id, outcome, timestamp, and a SQLSTATE-shaped `error_code` when present. It never logs the error message, SQL, rows, input values, or connection string. The pg client `error` listener logs only `{event: "neon_client_error", outcome: "connection_error", at}`. Every tool catches internal failures and returns a fixed generic `errorResult`; only explicit `ToolInputError`/validation messages reach the caller, and other-company vs missing-row lookup failures are identical apart from the caller-typed identifier.

## Owner limitation (`neondb_owner`)

- `neondb_owner` owns the tables and has `BYPASSRLS`. PostgreSQL refuses `ALTER ROLE neondb_owner NOBYPASSRLS` from SQL
  (`permission denied to alter role`); changing it requires a role with `CREATEROLE` plus `ADMIN` (or Neon project/infrastructure administration).
- `FORCE ROW LEVEL SECURITY` and the all-roles policy are still applied (migration 006; policy recreated for all roles by 008) so the schema is correct if ownership is later moved to a `NOBYPASSRLS` role. FORCE does **not** defeat an owner's `BYPASSRLS`.
- Owner `TRUNCATE` is revoked as well as connector `TRUNCATE` (migration 008), because RLS never covers `TRUNCATE` and table owners otherwise inherit the right implicitly; the global default table ACL removes `TRUNCATE` for future owner-created tables too.
- Consequence: owner connections can read/write across tenants if a query forgets its explicit `org_id` predicate. Every admin/script path therefore sets `app.tenant_id` and filters by `org_id` explicitly. This is also why `test/query-check.test.ts` deliberately compares connector output with BYPASSRLS-owner output: only the owner side can expose a missing explicit filter.
- `scripts/export-xlsx.mjs` (`npm run db:export`) is an intentional admin full-owner export, not tenant-scoped. It must not be exposed as a tenant-facing endpoint or run with user input as a tenant boundary.

## Admin and seed scripts

- `scripts/seed-company.mjs` runs as owner but uses `withTenantTransaction` (sets `app.tenant_id`) and explicit `org_id` predicates for every statement. It copies the five normalized tables from `demo-company` to a target organization, preserves surrogate ids, and is re-runnable. It intentionally does not copy staging tables; staging remains demo-company only. Multiple seeded companies intentionally share the same order/product/customer ids; composite keys prefixed with `org_id` allow that.
- `scripts/demo-anomalies.mjs` uses `beginDemo` to enter a demo-company tenant transaction.
- `scripts/migrate.mjs` reads `NEON_OWNER_DATABASE_URL`, applies numbered SQL files in order, records checksums in `schema_migrations`, and wraps each migration plus its record in one transaction. Never edit an already-applied migration; add a new numbered file.
- `scripts/provision-runtime-role.mjs` is the legacy role-provisioning helper; it now also applies the global default-function `REVOKE EXECUTE` fix, creates the tenant policy for all roles, and revokes `TRUNCATE` from the roles/owner/PUBLIC. Migration 005 must only be run with the intended connector password, since roles are project-wide.
- Both hosted branches have migrations 006, 007, and 008 applied. On production the current deployment switched application GUCs from `app.org_id` to `app.tenant_id`; 006 and 007 were applied immediately before deploying the Worker, and 008 was applied afterward (database-only tightening).
- Migration 008 (`008_policy_all_roles_and_owner_truncate.sql`) recreates each `tenant_isolation` policy without a `TO` clause so it applies to all roles, revokes `TRUNCATE` from `app_connector`, the table owner, and `PUBLIC` on all tables in `public`/`staging`, and removes `TRUNCATE` from the owner's global default table ACL.

## Migration 006 / 007 default-function privilege finding

- Migration 006 also intended to stop future owner-created functions from being executable by `PUBLIC`.
- On PostgreSQL 18.7 the per-schema statements
  `ALTER DEFAULT PRIVILEGES ... IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` (and the same for `staging`)
  were **no-ops**. Per-schema default privileges add to the built-in global defaults; a per-schema `REVOKE` cannot subtract the global `PUBLIC` execute default. `pg_default_acl` had no function row and a newly created test function still had `proacl = NULL` (`PUBLIC` executable).
- Migration 007 corrects this with the **global** statement (no `IN SCHEMA`):
  `ALTER DEFAULT PRIVILEGES FOR ROLE neondb_owner REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`.
  After 007, `pg_default_acl` has `defaclobjtype = 'f'`, `defaclnamespace = 0` (global), ACL `{neondb_owner=X/neondb_owner}`, and new owner-created functions get owner-only `proacl`.
- No functions currently exist in `public` or `staging`; existing-function revokes from 006 and the catalog checks remain in place.
- Do not edit migration 006 (already applied and checksummed); 007 is the additive fix. The provisioning script was updated with the same global revoke.

## Checks and which bug each one catches

Full local suite: `npm test` — 5 files, 60 tests passed; `npm run typecheck` clean.

- `test/db-roles.test.ts` (4 tests): static catalog guard. Verifies `app_connector` is not superuser/bypassrls, cannot create in `public`, exactly the 7 tenant tables have forced RLS and exact `tenant_isolation` policy names/all-roles `PUBLIC` role set/`USING`/`WITH CHECK`, `app_connector`, table owner, and `PUBLIC` lack `TRUNCATE` (and the owner global default table ACL lacks it), no executable functions or unsafe views/materialized views, global default function ACL is safe, and normalized PK/UNIQUE constraints include `org_id`.
- `test/tenant-isolation.test.ts` (6 tests): dynamic database + tool matrix using synthetic company B fixture:
  - Direct matrix: with no tenant every one of the 7 tables returns 0 rows; each company sees only its own counts/rows. For B, normalized counts are 1/1/1/2/1 and staging tables are 0; A is demo-company (47 orders, 55 items, etc.).
  - Write refusal: cross-company INSERT is denied with SQLSTATE `42501`; cross-company UPDATE/DELETE affect 0 rows; composite FK is rejected with `23503`.
  - 200 alternating tenant transactions on one shared connection prove `set_config(..., true)` does not leak across transactions.
  - All-tools matrix: every read-only business tool and every named business question returns A's data to A and B's data to B without leaking other-company tokens; write-tool not-found replies are identical for both companies; `create_order` happy path, duplicate-line rejection, and catalog-price-history behavior.
- `test/query-check.test.ts` (3 tests): compares structured outputs from the connector (RLS active) against the owner (BYPASSRLS) for company A and B across `describe_schema`, all 10 named questions, `compare_designs`, `list_orders`, and `get_sales_summary`; also compares not-found replies across connector/owner for `create_sales_order` and `create_order`. With correct explicit `org_id` predicates, results are identical.
- `test/stateless.test.ts` and `test/business-tools.test.ts`: schema/annotation/validation/tool inventory and existing business-tool fetcher expectations.

### Planted-bug proof (observed, then reverted)

1. **Weakened `public.orders` policy to `WITH CHECK (true)`**
   - `test/tenant-isolation.test.ts` cross-company write-refusal case failed because the planted policy accepted a cross-company INSERT.
   - `test/db-roles.test.ts` also failed with:
     `AssertionError: public.orders WITH CHECK predicate: expected 'true' to match /org_id\s*=\s*current_setting\('app\.…/u`
   - Fix restored: policy dropped/recreated with the real `org_id = current_setting('app.tenant_id', true)` predicate. Proves both static policy guard and dynamic behavior catch a broken `WITH CHECK`.

2. **Changed `fetchOrdersPage` to use `withDbClient` instead of `forTenant`**
   - The tool matrix in `test/tenant-isolation.test.ts` failed: `list_orders` ran outside a tenant transaction, so no `app.tenant_id` was set and the connector saw 0 orders instead of the company's rows.
   - Fix restored: handler uses `forTenant` again. Proves the matrix catches a query executed outside the tenant transaction (no GUC).

3. **Removed the explicit org predicate in `fetchOrdersPage`** (`o.org_id = $1` replaced with a tautology `$1::text IS NOT NULL`, while leaving RLS enabled and the tenant transaction intact)
   - The matrix-only run `npx vitest run test/tenant-isolation.test.ts -t "each company sees only"` still passed (2 passed). RLS hides other companies from `app_connector`, so the matrix cannot see that the SQL predicate is missing.
   - `npx vitest run test/query-check.test.ts -t "company A"` failed on `list_orders`: the connector got its correct 47 order groups, while the BYPASSRLS owner saw 49 groups — the 47 order ids shared across the three seeded companies collapsed into 3x item counts/totals (`ORD-2025-047`: 13.5 → 40.5, item_count 1 → 3), and company B's 2 unique order ids appeared as extra rows. Reverting the tautology restored identical outputs.
   - This proves the query-check is needed for missing explicit filter bugs that RLS masks; the planted filter was restored to `o.org_id = $1`.

A bug that breaks policy definitions (`WITH CHECK`, missing RLS) is caught statically by `db-roles` and dynamically by the isolation tests. A bug that skips the tenant transaction is caught by the tool matrix. A bug that forgets explicit `org_id` filtering while RLS remains healthy passes the matrix and is caught only by comparing connector vs owner outputs in `query-check`.


https://learn-mcp-step-06.448631.workers.dev/mcp

Reflections:
What i learned: this mcp server uses better auth for oauth 2.1, neon postgresql with hyperdrive for data storage, and row-level security with app.tenant_id guc to isolate companies - every query must include org_id = $1 as explicit filter plus rls policies enforced by postgres.

What was hard and how i got past it: understanding how the query-check.test.ts compares connector (rls-active) vs owner (bypassrls) outputs - i traced through the code to see how forTenant() sets the guc per-transaction, and how the explicit org_id predicates in every sql query ensure both the connector and owner see identical results when filters are correct.

What i will learn next on my own: how the kv note storage works with organization/user scoped keys, and what the migration scripts actually do when running npm run db:migrate - specifically how policy changes and role provisions are applied to the neon database.
