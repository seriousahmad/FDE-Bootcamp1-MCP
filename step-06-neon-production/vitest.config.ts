import { readFileSync } from "node:fs";
import { fileURLToPath, URL as NodeUrl } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

const fromRoot = (relativePath: string) =>
  fileURLToPath(new NodeUrl(relativePath, import.meta.url));

/**
 * The Hyperdrive binding requires a local connection string at test start
 * (`CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE`), but that value
 * is the least-privilege `app_rw` connection string and must not be committed.
 * Load it — and the other dev values — from the gitignored `.dev.vars` so a
 * plain `npm test` works without exporting anything by hand.
 */
function loadDevVars(): void {
  let text: string;
  try {
    text = readFileSync(fromRoot("./.dev.vars"), "utf8");
  } catch {
    return;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith("//")) {
      continue;
    }
    const equals = trimmed.indexOf("=");
    if (equals === -1) continue;
    const key = trimmed.slice(0, equals).trim();
    let value = trimmed.slice(equals + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (key !== "" && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadDevVars();

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
    }),
  ],
  resolve: {
    alias: [
      { find: /^pg$/, replacement: fromRoot("./node_modules/pg/lib/index.js") },
      {
        find: /^pg-protocol$/,
        replacement: fromRoot("./node_modules/pg-protocol/dist/index.js"),
      },
      {
        find: /^pg-pool$/,
        replacement: fromRoot("./node_modules/pg-pool/index.js"),
      },
      {
        find: /^pg-connection-string$/,
        replacement: fromRoot("./node_modules/pg-connection-string/index.js"),
      },
      {
        find: /^pg-cloudflare$/,
        replacement: fromRoot("./node_modules/pg-cloudflare/dist/index.js"),
      },
    ],
  },
  test: {
    include: ["test/**/*.test.ts"],
  },
});
