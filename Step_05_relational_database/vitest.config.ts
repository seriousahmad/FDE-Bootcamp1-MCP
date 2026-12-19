import { fileURLToPath, URL as NodeUrl } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

const fromRoot = (relativePath: string) =>
  fileURLToPath(new NodeUrl(relativePath, import.meta.url));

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
