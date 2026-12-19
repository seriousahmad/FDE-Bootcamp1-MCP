// Applies the numbered SQL files in db/migrations/ in order and records which
// ones ran, so re-running is a no-op.
//
// Usage:
//   npm run db:migrate            (reads NEON_DATABASE_URL from .dev.vars)
//   NEON_DATABASE_URL=... npm run db:migrate
//
// Each file runs in its own transaction together with the row that records it,
// so a file either fully applies and is recorded, or not at all.
import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import path from "node:path";
import { Client } from "pg";
import { connectionString, projectRoot } from "./lib.mjs";

const migrationsDir = path.join(projectRoot, "db", "migrations");

async function main() {
  const client = new Client({ connectionString: await connectionString() });
  // Without a listener a dropped connection would surface as an unhandled
  // 'error' event; log it so a failed migration exits with a clear message.
  client.on("error", (error) => {
    console.error("pg client error:", error);
  });

  await client.connect();

  try {
    // The connector role's password is a secret and must not be committed in a
    // migration file. The runner hands it to the migration through a
    // session-scoped GUC; migration 005 reads it with current_setting(...).
    if (process.env.APP_CONNECTOR_PASSWORD) {
      await client.query("SELECT set_config('app.connector_password', $1, false)", [
        process.env.APP_CONNECTOR_PASSWORD,
      ]);
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        filename   TEXT        PRIMARY KEY,
        checksum   TEXT        NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);

    const applied = await client.query(
      "SELECT filename, checksum FROM schema_migrations",
    );
    const appliedByName = new Map(
      applied.rows.map((row) => [row.filename, row.checksum]),
    );

    const files = (await readdir(migrationsDir))
      .filter((name) => name.endsWith(".sql"))
      .sort();

    let ran = 0;
    for (const filename of files) {
      const sql = await readFile(path.join(migrationsDir, filename), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const already = appliedByName.get(filename);

      if (already !== undefined) {
        if (already !== checksum) {
          throw new Error(
            `Migration ${filename} was already applied but its contents changed. ` +
              "Add a new migration instead of editing an applied one.",
          );
        }
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)",
          [filename, checksum],
        );
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw new Error(`Migration ${filename} failed: ${error.message}`);
      }

      console.log(`applied ${filename}`);
      ran += 1;
    }

    console.log(
      ran === 0
        ? `Up to date: ${files.length} migration(s) already applied.`
        : `Done: applied ${ran} migration(s).`,
    );
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
