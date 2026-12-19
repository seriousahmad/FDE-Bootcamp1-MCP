-- 007: Make the default-function revoke from 006 effective.
--
-- 006 ran:
--   ALTER DEFAULT PRIVILEGES ... IN SCHEMA public REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
--   ALTER DEFAULT PRIVILEGES ... IN SCHEMA staging REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
--
-- PostgreSQL adds per-schema default privileges to the built-in global defaults,
-- so a per-schema REVOKE cannot remove the global PUBLIC EXECUTE grant on
-- functions. Those statements are no-ops: pg_default_acl has no function row,
-- and a newly created function still has proacl NULL (PUBLIC can execute it).
-- The revoke must be global (no IN SCHEMA) to replace the built-in default.
-- Existing functions in public/staging were already revoked in 006; this only
-- changes the privileges of future functions created by the owner.

DO $$
BEGIN
  EXECUTE format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC',
    current_user
  );
END
$$;
