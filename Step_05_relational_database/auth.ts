// Better Auth CLI configuration (`npx auth generate`, `npx auth check`).
//
// The CLI discovers `auth.ts` at the project root and reads the `auth`
// export's `options` (models + plugin schema) in plain Node — no Worker
// bindings exist there, so `createAuth()` gets no URL and no secrets. That
// instance is never used at runtime; the Worker builds its own through
// `getAuth(env)` in `src/index.ts`.
//
// Schema generation and `auth check` introspect a database to diff the
// current tables against the wanted schema. Opening wrangler's local D1
// state file gives the CLI the real schema (so `auth check` is meaningful);
// with no local state it falls back to an in-memory `node:sqlite` database
// so `generate` can still compile a full CREATE-TABLE script for an empty
// schema. Better Auth duck-types the binding and picks its NodeSqliteDialect.
// D1 is always applied through `wrangler d1 execute`, never `auth migrate`.
//
// The D1 binding is cast because the CLI never talks to it as D1; the cast
// stays confined to this CLI-only file.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAuth } from "./src/auth";

function openLocalD1(): DatabaseSync | null {
  try {
    const dir = join(
      process.cwd(),
      ".wrangler",
      "state",
      "v3",
      "d1",
      "miniflare-D1DatabaseObject",
    );
    const files = readdirSync(dir).filter(
      (file) => file.endsWith(".sqlite") && file !== "metadata.sqlite",
    );
    return files.length === 1
      ? new DatabaseSync(join(dir, files[0]))
      : null;
  } catch {
    return null;
  }
}

const cliDatabase = (openLocalD1() ??
  new DatabaseSync(":memory:")) as unknown as D1Database;

export const auth = createAuth({ DB: cliDatabase });
