import { env } from "cloudflare:test";
import { Client } from "pg";
import { describe, expect, it } from "vitest";

const NORMALIZED_TABLES = [
  "categories",
  "customers",
  "order_items",
  "orders",
  "products",
];

const TENANT_TABLES = [
  ...NORMALIZED_TABLES.map((name) => `public.${name}`),
  "staging.flat_sales",
  "staging.sales_1nf",
].sort();

/**
 * The Worker connects to Neon as the least-privilege `app_connector` role.
 * These checks read the PostgreSQL catalogs as that role, so they fail if the
 * role, the row-level security policies, or the privileges around them drift.
 */
describe("connector database role", () => {
  it("is the Worker's role and cannot bypass row-level security", async () => {
    const connectionString =
      env.NEON_DATABASE_URL ?? env.HYPERDRIVE.connectionString;
    const client = new Client({ connectionString });
    client.on("error", () => {});
    await client.connect();

    try {
      const who = await client.query<{ current_user: string }>(
        "SELECT current_user",
      );
      expect(who.rows[0]?.current_user).toBe("app_connector");

      const role = await client.query<{
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolsuper: boolean;
      }>(
        `SELECT rolbypassrls, rolcreaterole, rolsuper
           FROM pg_roles
          WHERE rolname = current_user`,
      );
      expect(role.rows).toHaveLength(1);
      expect(role.rows[0]?.rolbypassrls).toBe(false);
      expect(role.rows[0]?.rolcreaterole).toBe(false);
      expect(role.rows[0]?.rolsuper).toBe(false);

      const schemaCreate = await client.query<{
        schema_name: string;
        can_create: boolean;
      }>(
        `SELECT n AS schema_name,
                has_schema_privilege(current_user, n, 'CREATE') AS can_create
           FROM unnest(ARRAY['public', 'staging']) AS n`,
      );
      expect(schemaCreate.rows).toHaveLength(2);
      for (const row of schemaCreate.rows) {
        expect(row.can_create, `CREATE on schema ${row.schema_name}`).toBe(
          false,
        );
      }
    } finally {
      await client.end().catch(() => {});
    }
  }, 30_000);

  it("forces row-level security on every tenant table with a real tenant policy", async () => {
    const connectionString =
      env.NEON_DATABASE_URL ?? env.HYPERDRIVE.connectionString;
    const client = new Client({ connectionString });
    client.on("error", () => {});
    await client.connect();

    try {
      const relations = await client.query<{
        schema_name: string;
        table_name: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
        owner_name: string;
      }>(
        `SELECT n.nspname AS schema_name,
                c.relname AS table_name,
                c.relrowsecurity,
                c.relforcerowsecurity,
                pg_get_userbyid(c.relowner) AS owner_name
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'staging')
            AND c.relkind IN ('r', 'p')
          ORDER BY 1, 2`,
      );

      const tenantRows = relations.rows.filter(
        (row) =>
          row.schema_name !== "public" ||
          row.table_name !== "schema_migrations",
      );
      expect(
        tenantRows.map((row) => `${row.schema_name}.${row.table_name}`).sort(),
      ).toEqual(TENANT_TABLES);
      for (const row of tenantRows) {
        const name = `${row.schema_name}.${row.table_name}`;
        expect(row.relrowsecurity, `RLS enabled on ${name}`).toBe(true);
        expect(row.relforcerowsecurity, `RLS forced on ${name}`).toBe(true);
      }
      expect(
        relations.rows
          .filter(
            (row) =>
              (row.schema_name !== "public" ||
                row.table_name !== "schema_migrations") &&
              (!row.relrowsecurity || !row.relforcerowsecurity),
          )
          .map((row) => `${row.schema_name}.${row.table_name}`),
      ).toEqual([]);

      const owner = relations.rows[0]?.owner_name;
      expect(owner).toBeTruthy();

      const policies = await client.query<{
        schemaname: string;
        tablename: string;
        policyname: string;
        roles: string;
        cmd: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT schemaname, tablename, policyname, roles, cmd, qual, with_check
           FROM pg_policies
          WHERE schemaname IN ('public', 'staging')
          ORDER BY 1, 2, 3`,
      );
      expect(policies.rows.map((row) => `${row.schemaname}.${row.tablename}`)).toEqual(
        TENANT_TABLES,
      );

      // The policy must compare org_id to the transaction-local tenant setting
      // on both USING and WITH CHECK; a bare WITH CHECK (true) would let writes
      // choose any company, and an old GUC name would not match set_config.
      const predicate = /org_id\s*=\s*current_setting\('app\.tenant_id'::text, true\)/u;
      for (const policy of policies.rows) {
        const name = `${policy.schemaname}.${policy.tablename}`;
        expect(policy.policyname, `${name} policy name`).toBe(
          "tenant_isolation",
        );
        expect(policy.cmd, `${name} policy command`).toBe("ALL");
        const roles = policy.roles
          .replace(/^\{|\}$/gu, "")
          .split(",")
          .map((role) => role.trim().replace(/^"|"$/gu, ""));
        expect(roles, `${name} policy roles (all roles / PUBLIC)`).toEqual([
          "public",
        ]);
        expect(policy.qual ?? "", `${name} USING predicate`).toMatch(predicate);
        expect(
          policy.with_check ?? "",
          `${name} WITH CHECK predicate`,
        ).toMatch(predicate);
      }
    } finally {
      await client.end().catch(() => {});
    }
  }, 30_000);

  it("cannot truncate, read an escape-hatch view, or execute a function", async () => {
    const connectionString =
      env.NEON_DATABASE_URL ?? env.HYPERDRIVE.connectionString;
    const client = new Client({ connectionString });
    client.on("error", () => {});
    await client.connect();

    try {
      const truncate = await client.query<{
        schema_name: string;
        table_name: string;
        connector_truncate: boolean;
        owner_truncate: boolean;
        public_truncate: boolean;
      }>(
        `SELECT n.nspname AS schema_name,
                c.relname AS table_name,
                has_table_privilege('app_connector', c.oid, 'TRUNCATE') AS connector_truncate,
                has_table_privilege(pg_get_userbyid(c.relowner), c.oid, 'TRUNCATE') AS owner_truncate,
                EXISTS (
                  SELECT 1
                    FROM aclexplode(COALESCE(c.relacl, acldefault('r', c.relowner))) AS a
                   WHERE a.grantee = 0 AND a.privilege_type = 'TRUNCATE'
                ) AS public_truncate
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'staging')
            AND c.relkind IN ('r', 'p', 'v', 'm')
          ORDER BY 1, 2`,
      );
      expect(truncate.rows.length).toBeGreaterThan(0);
      for (const row of truncate.rows) {
        const name = `${row.schema_name}.${row.table_name}`;
        expect(row.connector_truncate, `connector TRUNCATE on ${name}`).toBe(
          false,
        );
        expect(row.owner_truncate, `table owner TRUNCATE on ${name}`).toBe(
          false,
        );
        expect(row.public_truncate, `PUBLIC TRUNCATE on ${name}`).toBe(false);
      }

      // 008 also removes TRUNCATE from the owner's global default table ACL,
      // so a future owner-created table cannot be truncated either.
      const defaultTables = await client.query<{
        owner_truncate: boolean;
        public_truncate: boolean;
      }>(
        `SELECT EXISTS (
                  SELECT 1
                    FROM aclexplode(d.defaclacl) AS a
                   WHERE a.grantee = d.defaclrole
                     AND a.privilege_type = 'TRUNCATE'
                ) AS owner_truncate,
                EXISTS (
                  SELECT 1
                    FROM aclexplode(d.defaclacl) AS a
                   WHERE a.grantee = 0 AND a.privilege_type = 'TRUNCATE'
                ) AS public_truncate
           FROM pg_default_acl d
          WHERE d.defaclobjtype = 'r'
            AND d.defaclnamespace = 0
            AND d.defaclrole = (
              SELECT relowner FROM pg_class WHERE oid = 'public.orders'::regclass
            )`,
      );
      expect(defaultTables.rows).toHaveLength(1);
      expect(defaultTables.rows[0]?.owner_truncate).toBe(false);
      expect(defaultTables.rows[0]?.public_truncate).toBe(false);

      const functions = await client.query<{
        schema_name: string;
        function_name: string;
        security_definer: boolean;
        connector_execute: boolean;
      }>(
        `SELECT n.nspname AS schema_name,
                p.proname AS function_name,
                p.prosecdef AS security_definer,
                has_function_privilege('app_connector', p.oid, 'EXECUTE') AS connector_execute
           FROM pg_proc p
           JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname IN ('public', 'staging')
          ORDER BY 1, 2`,
      );
      expect(
        functions.rows.filter((row) => row.connector_execute),
        "functions executable by app_connector in public/staging",
      ).toEqual([]);
      expect(
        functions.rows.filter(
          (row) => row.security_definer && row.connector_execute,
        ),
        "reachable SECURITY DEFINER functions in public/staging",
      ).toEqual([]);

      const views = await client.query<{
        schema_name: string;
        view_name: string;
        relkind: string;
        reloptions: string[] | null;
        connector_select: boolean;
      }>(
        `SELECT n.nspname AS schema_name,
                c.relname AS view_name,
                c.relkind,
                c.reloptions,
                has_table_privilege('app_connector', c.oid, 'SELECT') AS connector_select
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname IN ('public', 'staging')
            AND c.relkind IN ('v', 'm')
          ORDER BY 1, 2`,
      );
      const unsafeViews = views.rows.filter(
        (row) =>
          row.connector_select &&
          (row.relkind === "m" ||
            !(row.reloptions ?? []).includes("security_invoker=true")),
      );
      expect(
        unsafeViews.map((row) => `${row.schema_name}.${row.view_name}`),
        "views/matviews readable by app_connector without security_invoker",
      ).toEqual([]);

      // 007 must set the global (schema-less) default ACL, not a per-schema one:
      // per-schema function defaults cannot remove PUBLIC's built-in EXECUTE.
      const defaultFunctions = await client.query<{
        owner_role: string;
        public_execute: boolean;
        owner_execute: boolean;
      }>(
        `SELECT r.oid::regrole::text AS owner_role,
                EXISTS (
                  SELECT 1
                    FROM aclexplode(d.defaclacl) AS a
                   WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'
                ) AS public_execute,
                EXISTS (
                  SELECT 1
                    FROM aclexplode(d.defaclacl) AS a
                   WHERE a.grantee = r.oid AND a.privilege_type = 'EXECUTE'
                ) AS owner_execute
           FROM pg_default_acl d
           JOIN pg_roles r ON r.oid = d.defaclrole
          WHERE d.defaclobjtype = 'f'
            AND d.defaclnamespace = 0
            AND d.defaclrole = (
              SELECT relowner FROM pg_class WHERE oid = 'public.orders'::regclass
            )`,
      );
      expect(defaultFunctions.rows).toHaveLength(1);
      expect(defaultFunctions.rows[0]?.public_execute).toBe(false);
      expect(defaultFunctions.rows[0]?.owner_execute).toBe(true);
    } finally {
      await client.end().catch(() => {});
    }
  }, 30_000);

  it("has org_id in every primary and unique key of the normalized sales tables", async () => {
    const connectionString =
      env.NEON_DATABASE_URL ?? env.HYPERDRIVE.connectionString;
    const client = new Client({ connectionString });
    client.on("error", () => {});
    await client.connect();

    try {
      const constraints = await client.query<{
        table_name: string;
        constraint_type: string;
        columns: string[];
      }>(
        `SELECT c.conrelid::regclass::text AS table_name,
                c.contype::text AS constraint_type,
                array_agg(a.attname::text ORDER BY k.ord) AS columns
           FROM pg_constraint c
           JOIN pg_class rel ON rel.oid = c.conrelid
           JOIN pg_namespace n ON n.oid = rel.relnamespace
           CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
          WHERE n.nspname = 'public'
            AND c.contype IN ('p', 'u')
          GROUP BY 1, 2
          ORDER BY 1, 2`,
      );

      const businessConstraints = constraints.rows.filter(
        (row) => row.table_name !== "schema_migrations",
      );
      const primaryKeyTables = new Set(
        businessConstraints
          .filter((row) => row.constraint_type === "p")
          .map((row) => row.table_name),
      );
      for (const table of NORMALIZED_TABLES) {
        expect(primaryKeyTables.has(table), `primary key on ${table}`).toBe(
          true,
        );
      }
      for (const constraint of businessConstraints) {
        expect(
          constraint.columns.includes("org_id"),
          `${constraint.constraint_type} on ${constraint.table_name} includes org_id: ${constraint.columns.join(", ")}`,
        ).toBe(true);
      }
    } finally {
      await client.end().catch(() => {});
    }
  }, 30_000);
});
