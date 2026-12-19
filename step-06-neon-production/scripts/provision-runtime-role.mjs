// Provision the least-privilege runtime role and row-level security for the
// Neon (Postgres) business database.
//
// Run this as the OWNER role (the role that owns the tables), once per Neon
// branch, after the schema migrations:
//
//   APP_RW_PASSWORD=... APP_RO_PASSWORD=... npm run db:provision
//
// This is the legacy step-05 provisioning script for the experimental app_rw /
// app_ro roles. The Worker now connects as `app_connector`, created in migration
// 005 and hardened with the other roles in migration 006.
//
// It is idempotent: re-running ALTERs the password and re-applies grants and
// policies. The runtime `app_rw` role has NO BYPASSRLS, so the row-level
// security policies below are enforced for its connection. The owner role
// keeps BYPASSRLS, so migrations and seed scripts that need it are unaffected.
//
// Secrets stay out of the SQL: passwords come from the environment, never from
// a committed file.
import { Client } from "pg";
import { loadDevVars } from "./lib.mjs";

const RLS_TABLES = [
  "customers",
  "categories",
  "products",
  "orders",
  "order_items",
];

function ownerConnectionString() {
  return (
    process.env.NEON_OWNER_DATABASE_URL ??
    process.env.NEON_DATABASE_URL ??
    process.env.DATABASE_URL
  );
}

function sqlLiteral(value) {
  return `'${value.replaceAll("'", "''")}'`;
}

/** Build the app_rw/app_ro connection string from the owner URL + new password. */
function withCredentials(ownerUrl, user, password) {
  const url = new URL(ownerUrl);
  url.username = user;
  url.password = password;
  return url.toString();
}

async function main() {
  await loadDevVars();

  const ownerUrl = ownerConnectionString();
  if (!ownerUrl) {
    throw new Error(
      "NEON_OWNER_DATABASE_URL (or NEON_DATABASE_URL) is not set.",
    );
  }

  const rwPassword = process.env.APP_RW_PASSWORD;
  if (!rwPassword) {
    throw new Error("APP_RW_PASSWORD is required to provision the app_rw role.");
  }
  const roPassword = process.env.APP_RO_PASSWORD;

  const client = new Client({ connectionString: ownerUrl });
  client.on("error", (error) =>
    console.error("pg client error (connection dropped):", error),
  );
  await client.connect();

  try {
    const dbName = (await client.query("SELECT current_database()")).rows[0]
      .current_database;
    const ownerName = (await client.query("SELECT current_user")).rows[0]
      .current_user;

    await client.query("BEGIN");
    try {
      // Roles (attributes explicitly exclude every administrative escape hatch).
      await client.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_rw') THEN
            CREATE ROLE app_rw LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
              NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 20;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_ro') THEN
            CREATE ROLE app_ro LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE
              NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 5;
          END IF;
        END $$;
      `);

      await client.query(
        `ALTER ROLE app_rw WITH PASSWORD ${sqlLiteral(rwPassword)}`,
      );
      if (roPassword) {
        await client.query(
          `ALTER ROLE app_ro WITH PASSWORD ${sqlLiteral(roPassword)}`,
        );
      }

      // Connection path, one layer at a time.
      await client.query(
        `GRANT CONNECT ON DATABASE "${dbName}" TO app_rw, app_ro`,
      );
      await client.query(`GRANT USAGE ON SCHEMA public TO app_rw, app_ro`);
      await client.query(`GRANT USAGE ON SCHEMA staging TO app_rw, app_ro`);

      // Data privileges: app_rw reads and writes rows; app_ro only reads.
      await client.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO app_rw`,
      );
      await client.query(
        `GRANT SELECT ON ALL TABLES IN SCHEMA public TO app_ro`,
      );
      // The compare tool reads the single-tenant staging import.
      await client.query(
        `GRANT SELECT ON ALL TABLES IN SCHEMA staging TO app_rw, app_ro`,
      );
      await client.query(
        `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_rw`,
      );

      // Future tables created by the owner inherit the same grants.
      await client.query(`
        ALTER DEFAULT PRIVILEGES FOR ROLE "${ownerName}" IN SCHEMA public
          GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO app_rw;
        ALTER DEFAULT PRIVILEGES FOR ROLE "${ownerName}" IN SCHEMA public
          GRANT SELECT ON TABLES TO app_ro;
        ALTER DEFAULT PRIVILEGES FOR ROLE "${ownerName}" IN SCHEMA public
          GRANT USAGE, SELECT ON SEQUENCES TO app_rw;
        -- Must be global (no IN SCHEMA): a per-schema revoke cannot remove the
        -- built-in global PUBLIC EXECUTE grant on functions.
        ALTER DEFAULT PRIVILEGES FOR ROLE "${ownerName}"
          REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
      `);

      // Row-level security: every business table is partitioned by org_id and
      // visible only while app.tenant_id (set transaction-locally per request)
      // is the row's org. When the setting is absent, current_setting(..., true)
      // is NULL, so the comparison is NULL and no rows are visible — a safe
      // default for any query that forgets to set the tenant.
      for (const table of RLS_TABLES) {
        await client.query(`ALTER TABLE public.${table} ENABLE ROW LEVEL SECURITY`);
        await client.query(`ALTER TABLE public.${table} FORCE ROW LEVEL SECURITY`);
        await client.query(
          `DROP POLICY IF EXISTS tenant_isolation ON public.${table}`,
        );
        await client.query(`
          CREATE POLICY tenant_isolation ON public.${table}
            FOR ALL
            USING (org_id = current_setting('app.tenant_id', true))
            WITH CHECK (org_id = current_setting('app.tenant_id', true))
        `);
      }
      await client.query(
        `REVOKE TRUNCATE ON ALL TABLES IN SCHEMA public FROM app_rw, app_ro, "${ownerName}", PUBLIC`,
      );
      await client.query(
        `REVOKE TRUNCATE ON ALL TABLES IN SCHEMA staging FROM app_rw, app_ro, "${ownerName}", PUBLIC`,
      );
      await client.query(
        `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA public FROM app_rw, app_ro, PUBLIC`,
      );
      await client.query(`
        ALTER DEFAULT PRIVILEGES FOR ROLE "${ownerName}"
          REVOKE TRUNCATE ON TABLES FROM "${ownerName}";
      `);

      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    console.log("Provisioned app_rw (read/write, RLS) and app_ro (read-only).");
    console.log("RLS enabled on:", RLS_TABLES.join(", "));
    console.log("\napp_rw connection string (put in Hyperdrive + .dev.vars):");
    console.log(withCredentials(ownerUrl, "app_rw", rwPassword));
    if (roPassword) {
      console.log("\napp_ro connection string (optional, read-only):");
      console.log(withCredentials(ownerUrl, "app_ro", roPassword));
    }
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
