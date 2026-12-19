import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { noteScopePrefix, type NoteScope } from "./notes-store";

/**
 * DELIBERATELY BAD TOOL — for comparison only.
 *
 * This is the "before" example for COMPARISON.md. It is NOT part of the live
 * toolset. When `ENABLE_BAD_TOOL=true` the server exposes this tool *instead*
 * of the four good tools, so the same rep prompts can be compared honestly.
 *
 * Why it is bad:
 * - Vague name ("manage_notes") and description ("Handles notes") — the model
 *   cannot tell what it does or when to pick it.
 * - Loose schema: an untyped `action` string and `data: any`. Every caller
 *   invents its own shape, and bad input is accepted instead of rejected.
 * - Returns a plain-text blob, so clients cannot parse the result.
 * - No annotations, so the client cannot tell reads from destructive writes.
 * - No recoverable errors: a missing id quietly returns "Not found".
 */
export function registerBadNotesTool(
  server: McpServer,
  kv: KVNamespace,
  scope: NoteScope,
): void {
  const prefix = `${noteScopePrefix(scope)}badnote:`;
  server.registerTool(
    "manage_notes",
    {
      title: "Manage notes",
      description: "Handles notes",
      inputSchema: z.object({
        action: z.string(),
        data: z.any(),
      }),
    },
    async ({ action, data }) => {
      if (action === "create") {
        const id = crypto.randomUUID();
        await kv.put(`${prefix}${id}`, JSON.stringify(data));
        return {
          content: [{ type: "text" as const, text: `Created ${id}` }],
        };
      }

      if (action === "list") {
        const list = await kv.list({ prefix });
        const values = await Promise.all(
          list.keys.map((key) => kv.get(key.name)),
        );
        return {
          content: [{ type: "text" as const, text: values.join("\n") }],
        };
      }

      if (action === "get" || action === "delete") {
        const id = (data as { id?: string } | undefined)?.id ?? String(data);
        const key = `${prefix}${id}`;

        if (action === "get") {
          const value = await kv.get(key);
          return {
            content: [
              { type: "text" as const, text: value ?? "Not found" },
            ],
          };
        }

        await kv.delete(key);
        return {
          content: [{ type: "text" as const, text: `Deleted ${id}` }],
        };
      }

      return {
        content: [{ type: "text" as const, text: `Action ${action} done` }],
      };
    },
  );
}
