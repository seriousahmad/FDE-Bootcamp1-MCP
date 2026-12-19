-- 008: Make the tenant policy apply to all roles and deny TRUNCATE to the owner.
--
-- * Migration 006 named only app_connector and neondb_owner in the policy's
--   TO clause. The policy should apply to every role: recreating it without a
--   TO clause uses PostgreSQL's default PUBLIC (all roles), so any future
--   reader/loader role is covered automatically and a table owner without
--   BYPASSRLS is enforced under FORCE ROW LEVEL SECURITY.
-- * Row-level security never applies to TRUNCATE. Table owners have TRUNCATE
--   implicitly on their own tables unless it is revoked, so revoke TRUNCATE
--   from the connector, the table owner, and PUBLIC on every existing table.
--   Also remove TRUNCATE from the owner's global default table ACL so future
--   owner-created tables cannot be truncated either.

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
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %s', tenant_table);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL '
      || 'USING (org_id = current_setting(''app.tenant_id'', true)) '
      || 'WITH CHECK (org_id = current_setting(''app.tenant_id'', true))',
      tenant_table
    );
  END LOOP;

  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE TRUNCATE ON TABLES FROM %I',
    owner_name,
    owner_name
  );
  EXECUTE format(
    'REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM app_connector, %I, PUBLIC',
    owner_name
  );
  EXECUTE format(
    'REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM app_connector, %I, PUBLIC',
    owner_name
  );
END
$$;
