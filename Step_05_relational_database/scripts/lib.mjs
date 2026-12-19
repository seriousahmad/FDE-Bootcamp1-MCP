// Shared helpers for the Node-side database scripts (migrate, demo).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const projectRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Minimal parser for Cloudflare's .dev.vars (KEY=VALUE, `#`/`//` comments). */
export async function loadDevVars() {
  let text;
  try {
    text = await readFile(path.join(projectRoot, ".dev.vars"), "utf8");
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
    if (key !== "" && !(key in process.env)) process.env[key] = value;
  }
}

/** Resolve the Neon connection string from the env or .dev.vars. */
export async function connectionString() {
  await loadDevVars();
  const value = process.env.NEON_DATABASE_URL ?? process.env.DATABASE_URL;
  if (!value) {
    throw new Error(
      "NEON_DATABASE_URL is not set. Set it in your shell or in .dev.vars.",
    );
  }
  return value;
}
