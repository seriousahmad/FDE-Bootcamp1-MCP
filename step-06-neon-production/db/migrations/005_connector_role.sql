-- 005: The server's connector role.
--
-- The Worker connects through Hyperdrive as `app_connector`. This role must be
-- able to read and write business rows but must NOT be able to change the
-- schema, and must NOT have BYPASSRLS, or row-level security would be skipped
-- for every query the Worker makes.
--
-- Why create it here and not in the Neon console or API: roles created through
-- the console/API are added to `neon_superuser`, which carries BYPASSRLS. A role
-- created with plain SQL by the table owner does not, so `CREATE ROLE ...
-- NOBYPASSRLS` is the only way to guarantee the attribute is false.
--
-- The password is never written into this file. The migration runner puts the
-- value into the transaction-local GUC `app.connector_password` (from the
-- APP_CONNECTOR_PASSWORD environment variable) before applying migrations; if
-- the GUC is absent (for example, a read-only or offline run) the role is
-- created without a password and one can be set later with ALTER ROLE.
--
-- Idempotent: re-running only re-applies the password and grants.

DO $$
DECLARE
  connector_password text := current_setting('app.connector_password', true);
  owner_name text := current_user;
  db_name text := current_database();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_connector') THEN
    CREATE ROLE app_connector LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
      NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20;
  END IF;

  IF connector_password IS NOT NULL AND connector_password <> '' THEN
    EXECUTE format('ALTER ROLE app_connector WITH PASSWORD %L', connector_password);
  END IF;

  -- Defensive: a connector role must never inherit the Neon superuser, because
  -- that role bypasses every policy.
  IF EXISTS (
    SELECT 1
      FROM pg_auth_members m
      JOIN pg_roles r ON r.oid = m.roleid
     WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = 'app_connector')
       AND r.rolname = 'neon_superuser'
  ) THEN
    EXECUTE 'REVOKE neon_superuser FROM app_connector';
  END IF;

  EXECUTE format('GRANT CONNECT ON DATABASE %I TO app_connector', db_name);
END
$$;

-- Read/write rows, never change shape.
GRANT USAGE ON SCHEMA public TO app_connector;
GRANT USAGE ON SCHEMA staging TO app_connector;

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_connector;
GRANT SELECT ON ALL TABLES IN SCHEMA staging TO app_connector;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_connector;

-- Least privilege: no CREATE (so no new tables/indexes/types), no TRUNCATE
-- (row-level security does not apply to TRUNCATE).
REVOKE CREATE ON SCHEMA public FROM app_connector;
REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM app_connector;

-- Future tables created by the owner inherit the same row privileges.
DO $$
BEGIN
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_connector',
    current_user
  );
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO app_connector',
    current_user
  );
END
$$;
