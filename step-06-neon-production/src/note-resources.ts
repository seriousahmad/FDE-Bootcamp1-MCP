import { ResourceTemplate } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { ResourceNotFoundError } from "@modelcontextprotocol/server";
import { getNote, listNotes, type NoteScope } from "./notes-store";

/**
 * Notes are exposed as MCP resources so a rep can attach an account's notes
 * to a chat. Every note is addressable at `note://{noteId}`:
 *
 * - `resources/list`        — enumerates the stored notes as resources
 * - `resources/templates/list` — advertises the `note://{id}` template
 * - `resources/read`        — returns the note text for one `note://{id}` URI
 *
 * The `listChanged` capability is declared automatically by the SDK once a
 * resource (or template) is registered, so clients that opened a
 * `subscriptions/listen` stream with `resourcesListChanged: true` receive
 * `notifications/resources/list_changed` whenever a note is created or
 * deleted (see `src/index.ts`, which publishes through the handler's
 * `notify.resourcesChanged()` control).
 */
export function registerNoteResources(
  server: McpServer,
  kv: KVNamespace,
  scope: NoteScope,
): void {
  const template = new ResourceTemplate("note://{id}", {
    list: async () => {
        const notes = await listNotes(kv, scope, { limit: 50, offset: 0 });
      return {
        resources: notes.map((note) => ({
          uri: `note://${note.noteId}`,
          name: note.noteId,
          title: `Note for ${note.account}`,
          description: note.text.slice(0, 120),
          mimeType: "text/plain",
          annotations: {
            audience: ["user", "assistant"],
            priority: 0.6,
            lastModified: note.createdAt,
          },
        })),
      };
    },
    complete: {
      id: async (value) => {
      const notes = await listNotes(kv, scope, { limit: 50, offset: 0 });
        return notes
          .map((note) => note.noteId)
          .filter((noteId) => noteId.startsWith(value));
      },
    },
  });

  server.registerResource(
    "account-notes",
    template,
    {
      title: "Account notes",
      description:
        "Sales-rep account notes; one resource per note, addressed as note://{id}.",
      mimeType: "text/plain",
    },
    async (uri, variables) => {
      // `note://{id}` is a simple (non-exploded) variable, so it is a plain
      // string at runtime; the Variables type also allows arrays.
      const id = Array.isArray(variables.id) ? variables.id[0] : variables.id;
      const note = id !== undefined ? await getNote(kv, scope, id) : null;
      if (note === null) {
        // Maps to the JSON-RPC -32602 "Resource not found" error the spec
        // requires for a URI that does not exist.
        throw new ResourceNotFoundError(uri.href);
      }

      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/plain",
            text: note.text,
          },
        ],
      };
    },
  );
}
