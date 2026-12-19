import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  NOTE_TYPE_VALUES,
  NoteSchema,
  createNote,
  deleteNote,
  getNote,
  listNotes,
  type NoteScope,
} from "./notes-store";

/**
 * These schemas are the contract the model reads. They are deliberately tight:
 * required fields are required, strings have hard limits, `type` is a closed
 * enum, dates must be ISO, and unknown fields are rejected so a typo fails
 * loudly instead of being silently ignored.
 */

export const listNotesInput = z.strictObject({
  account: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe(
      'Filter to a single account by name. Example: "Karachi Foods". Omit to search notes across all accounts.',
    ),
  keyword: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe(
      'Case-insensitive keyword matched against note text and account. Example: "price list".',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(20)
    .describe("Maximum number of notes to return (1-50). Defaults to 20."),
  offset: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe(
      "Number of newest matching notes to skip before returning this page. Use the previous response's next_offset to fetch the next page. Defaults to 0.",
    ),
});

export const getNoteInput = z.strictObject({
  noteId: z
    .uuid()
    .describe(
      'The note UUID returned by list_notes or create_note. Example: "3f2b8c1e-5d4a-4c2b-9e10-7a6f5d4c3b2a".',
    ),
});

export const createNoteInput = z
  .strictObject({
    account: z
      .string()
      .min(1)
      .max(80)
      .describe('Account (customer) name. Example: "Karachi Foods".'),
    text: z
      .string()
      .min(1)
      .max(1000)
      .describe(
        'The note body, up to 1,000 characters. Example: "Called Ali; wants a price list on Friday."',
      ),
    type: z
      .enum(NOTE_TYPE_VALUES)
      .describe(
        'Kind of interaction: "call", "meeting", "follow-up", or "other".',
      ),
    followUpDate: z.iso
      .date()
      .optional()
      .describe(
        'Follow-up date as an ISO date (YYYY-MM-DD). Required when type is "follow-up". Example: "2026-12-04".',
      ),
  })
  .refine(
    (value) => value.type !== "follow-up" || value.followUpDate !== undefined,
    {
      message: 'followUpDate is required when type is "follow-up".',
      path: ["followUpDate"],
    },
  );

export const deleteNoteInput = z.strictObject({
  noteId: z
    .uuid()
    .describe(
      'The note UUID to delete. Example: "3f2b8c1e-5d4a-4c2b-9e10-7a6f5d4c3b2a".',
    ),
});

const noteOutput = NoteSchema;

export const listNotesOutput = z.object({
  notes: z.array(noteOutput),
  count: z.number().int(),
  offset: z.number().int(),
  has_more: z.boolean(),
  next_offset: z.number().int().nullable(),
  filters: z.object({
    account: z.string().optional(),
    keyword: z.string().optional(),
    limit: z.number().int(),
  }),
});

export const getNoteOutput = z.object({ note: noteOutput });

export const createNoteOutput = z.object({ note: noteOutput });

export const deleteNoteOutput = z.object({ deleted: noteOutput });

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function errorResult(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Register the four account-note tools on the server.
 *
 * `onNotesChanged` fires after a successful create or delete so the caller
 * can publish `notifications/resources/list_changed` to clients that hold an
 * open `subscriptions/listen` stream (see `src/index.ts`).
 */
export function registerNotesTools(
  server: McpServer,
  kv: KVNamespace,
  scope: NoteScope,
  onNotesChanged: () => void,
): void {
  server.registerTool(
    "list_notes",
    {
      title: "List account notes",
      description:
        'List sales notes, newest first, optionally filtered to one account and a keyword. Use when a rep asks what was said, promised, or discussed, e.g. "What did I promise Karachi Foods?" or "Show my notes for Karachi Foods". Do NOT use to fetch a note by its exact ID (use get_note) and do NOT use to change or remove data.',
      inputSchema: listNotesInput,
      outputSchema: listNotesOutput,
      annotations: READ_ONLY,
    },
    async ({ account, keyword, limit, offset }) => {
      try {
        // Fetch one extra note to tell whether another page exists, then trim.
        const page = await listNotes(kv, scope, {
          account,
          keyword,
          limit: limit + 1,
          offset,
        });
        const hasMore = page.length > limit;
        const notes = page.slice(0, limit);
        const scopeLabel =
          account !== undefined ? ` for ${account}` : " across all accounts";
        return {
          content: [
            {
              type: "text" as const,
              text: `Found ${notes.length} note(s)${scopeLabel}${
                hasMore ? " (more available)" : ""
              }.`,
            },
            ...notes.map((note) => ({
              type: "text" as const,
              text: `Note ${note.noteId}: ${note.type} on ${note.account}. ${note.text}`,
            })),
          ],
          structuredContent: {
            notes,
            count: notes.length,
            offset,
            has_more: hasMore,
            next_offset: hasMore ? offset + notes.length : null,
            filters: { account, keyword, limit },
          },
        };
      } catch {
        return errorResult(
          "Could not read notes from storage. Try again; if it keeps failing, tell the rep the notes service is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "get_note",
    {
      title: "Get one note",
      description:
        "Fetch a single account note by its exact note ID (UUID). Use when you already have a noteId from list_notes or create_note and need the full note. Do NOT use to search or browse notes (use list_notes) and do NOT use to delete (use delete_note).",
      inputSchema: getNoteInput,
      outputSchema: getNoteOutput,
      annotations: READ_ONLY,
    },
    async ({ noteId }) => {
      try {
        const note = await getNote(kv, scope, noteId);
        if (note === null) {
          return errorResult(
            `No note with ID "${noteId}". It may have been deleted. Call list_notes to find the correct note ID.`,
          );
        }

        return {
          content: [
            {
              type: "text" as const,
              text: `Note ${note.noteId}: ${note.type} on ${note.account}. ${note.text}`,
            },
          ],
          structuredContent: { note },
        };
      } catch {
        return errorResult(
          "Could not read the note from storage. Try again; if it keeps failing, tell the rep the notes service is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "create_note",
    {
      title: "Create account note",
      description:
        'Record a new note about an account, e.g. "Called Ali; wants a price list Friday". Use when a rep reports something that should be remembered about a customer. Do NOT use to read notes (use list_notes/get_note) or to edit an existing note; notes are immutable, so add a new note instead.',
      inputSchema: createNoteInput,
      outputSchema: createNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (input) => {
      try {
        const note = await createNote(kv, scope, input);
        onNotesChanged();
        return {
          content: [
            {
              type: "text" as const,
              text: `Created note ${note.noteId} for ${note.account}.`,
            },
          ],
          structuredContent: { note },
        };
      } catch {
        return errorResult(
          "Could not save the note. Try again with the same fields; if it keeps failing, tell the rep the notes service is unavailable.",
        );
      }
    },
  );

  server.registerTool(
    "delete_note",
    {
      title: "Delete account note",
      description:
        'Permanently delete one note by its exact note ID (UUID). Use only when the rep explicitly asks to remove a specific note. Do NOT use to edit a note (notes are immutable; add a new note) and do NOT use to search (use list_notes). This cannot be undone, so confirm the note ID first.',
      inputSchema: deleteNoteInput,
      outputSchema: deleteNoteOutput,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ noteId }) => {
      try {
        const deleted = await deleteNote(kv, scope, noteId);
        if (deleted === null) {
          return errorResult(
            `No note with ID "${noteId}", so nothing was deleted. Call list_notes to find the correct note ID.`,
          );
        }

        onNotesChanged();
        return {
          content: [
            {
              type: "text" as const,
              text: `Deleted note ${deleted.noteId} from ${deleted.account}: "${deleted.text}"`,
            },
          ],
          structuredContent: { deleted },
        };
      } catch {
        return errorResult(
          "Could not delete the note. Try again; if it keeps failing, tell the rep the notes service is unavailable.",
        );
      }
    },
  );
}
