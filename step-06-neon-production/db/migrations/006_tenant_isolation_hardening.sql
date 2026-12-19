-- 006: Close the gaps around row-level security.
--
-- * The tenant setting is now app.tenant_id, set transaction-locally by the
--   Worker's single forTenant helper. Policies compare org_id against it.
-- * Every tenant-bearing table (the five normalized tables plus the two legacy
--   staging tables used by compare_designs) gets RLS enabled AND forced, with
--   the policy applied to the connector and to the table owner.
-- * staging.flat_sales and staging.sales_1nf are tenant-scoped too: the raw
--   import belongs to demo-company, so another company can no longer read it
--   through compare_designs.
-- * The connector cannot TRUNCATE any table, cannot execute functions in the
--   business schemas, and cannot read views or materialized views, because a
--   non-security_invoker view or a SECURITY DEFINER function would run with
--   the owner's privileges and skip the policies. New functions created by the
--   owner also stop granting EXECUTE to PUBLIC by default.
--
-- Note on the owner: neondb_owner is the Neon project owner role. It owns the
-- tables and has BYPASSRLS, and this migration cannot ALTER ROLE neondb_owner
-- (PostgreSQL requires CREATEROLE plus ADMIN option to change another role).
-- FORCE ROW LEVEL SECURITY and the owner-targeted policy are applied anyway so
-- the schema is right if ownership is ever moved to a NOBYPASSRLS role; the
-- owner limitation is recorded in NOTES.md. Admin scripts that connect as the
-- owner explicitly set app.tenant_id and filter every statement by org_id.

-- The legacy import tables held only demo-company's data. Backfill the tenant
-- column and keep the default so the old import scripts keep working.
ALTER TABLE staging.flat_sales
  ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'demo-company';
ALTER TABLE staging.sales_1nf
  ADD COLUMN IF NOT EXISTS org_id TEXT NOT NULL DEFAULT 'demo-company';

DO $$
DECLARE
  owner_name text := current_user;
  tenant_table text;
  tenant_tables text[] := ARRAY[
    'public.customers',
    'public.categories',
    'public.products',
    'public.orders',
    'public.order_items',
    'staging.flat_sales',
    'staging.sales_1nf'
  ];
BEGIN
  FOREACH tenant_table IN ARRAY tenant_tables LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tenant_table);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tenant_table);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tenant_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO app_connector, %I '
      || 'USING (org_id = current_setting(''app.tenant_id'', true)) '
      || 'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tenant_table,
      owner_name
    );
  END LOOP;
END
$$;

-- Row-level security does not apply to TRUNCATE. The connector was never
-- granted it, but revoke it explicitly (including from PUBLIC) and make the
-- intent part of the migration record.
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM app_connector, PUBLIC;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM app_connector, PUBLIC;

-- Views and materialized views do not run as the caller unless they are
-- security_invoker; functions marked SECURITY DEFINER run as their owner.
-- Neither role may hand the connector one of those escape hatches.
DO $$
DECLARE
  obj record;
BEGIN
  FOR obj IN
    SELECT n.nspname AS schema_name, c.relname AS rel_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname IN ('public', 'staging')
       AND c.relkind IN ('v', 'm')
  LOOP
    EXECUTE format(
      'REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM app_connector, PUBLIC',
      obj.schema_name,
      obj.rel_name
    );
  END LOOP;

  FOR obj IN
    SELECT n.nspname AS schema_name,
           p.proname AS func_name,
           pg_get_function_identity_arguments(p.oid) AS args
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname IN ('public', 'staging')
  LOOP
    EXECUTE format(
      'REVOKE EXECUTE ON FUNCTION %I.%I(%s) FROM app_connector, PUBLIC',
      obj.schema_name,
      obj.func_name,
      obj.args
    );
  END LOOP;
END
$$;

-- Future functions created by the owner must not grant EXECUTE to PUBLIC
-- implicitly. (The owner's tables/views default grants from 005 only cover
-- SELECT/INSERT/UPDATE/DELETE; the role check fails if an unsafe view appears.)
DO $$
BEGIN
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC',
    current_user
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC',
    current_user
  );
END
$$;
