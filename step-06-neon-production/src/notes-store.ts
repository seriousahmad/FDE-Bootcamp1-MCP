import { z } from "zod";

export const NOTE_TYPES = ["call", "meeting", "follow-up", "other"] as const;
const NOTE_TYPE_ENUM = z.enum(NOTE_TYPES);

/**
 * Maximum epoch used to encode a "newest-first" timestamp into a KV key.
 *
 * KV lists keys in lexicographic ascending order, so the key embeds an inverted
 * (MAX - now) timestamp. Newer notes therefore sort first under a prefix scan.
 * 13 digits covers every millisecond since 1970 until far beyond year 2286.
 */
const MAX_INVERTED_EPOCH = 9_999_999_999_999;

const NOTE_PREFIX = "note:";
const NOTE_INDEX_PREFIX = "noteid:";

/**
 * Identity every note operation runs in: the company the OAuth token was
 * issued for plus the signed-in user. Keys are partitioned by both, so a token
 * for one user can never read, list, or delete another user's notes.
 */
export interface NoteScope {
  organizationId: string;
  userId: string;
}

/** KV key prefix shared by every note key owned by this scope. */
export function noteScopePrefix(scope: NoteScope): string {
  return `org:${scope.organizationId}:user:${scope.userId}:`;
}

export interface Note {
  /** Stable UUID identifying this note across list/get/delete. */
  noteId: string;
  /** Account name exactly as the rep typed it, e.g. "Karachi Foods". */
  account: string;
  /** Slug derived from the account name; used inside the KV key. */
  accountId: string;
  /** The note body. */
  text: string;
  /** Interaction kind. */
  type: (typeof NOTE_TYPES)[number];
  /** ISO date (YYYY-MM-DD) for a follow-up, when relevant. */
  followUpDate?: string;
  /** ISO timestamp of when the note was recorded. */
  createdAt: string;
}

export const NoteSchema = z.object({
  noteId: z.string(),
  account: z.string(),
  accountId: z.string(),
  text: z.string(),
  type: NOTE_TYPE_ENUM,
  followUpDate: z.string().optional(),
  createdAt: z.string(),
});

export const NOTE_TYPE_VALUES = NOTE_TYPES;

/** Turn an account display name into a stable, key-safe slug. */
export function slugifyAccount(account: string): string {
  const slug = account
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

  return slug.length > 0 ? slug : "account";
}

function invertedTimestamp(epochMs: number): string {
  return String(MAX_INVERTED_EPOCH - epochMs).padStart(13, "0");
}

function primaryKey(scope: NoteScope, note: Note): string {
  const epochMs = Date.parse(note.createdAt);
  return `${noteScopePrefix(scope)}${NOTE_PREFIX}${note.accountId}:${invertedTimestamp(epochMs)}:${note.noteId}`;
}

function indexKey(scope: NoteScope, noteId: string): string {
  return `${noteScopePrefix(scope)}${NOTE_INDEX_PREFIX}${noteId}`;
}

export interface CreateNoteInput {
  account: string;
  text: string;
  type: Note["type"];
  followUpDate?: string;
}

/** Persist a note and its lookup index. Returns the stored note. */
export async function createNote(
  kv: KVNamespace,
  scope: NoteScope,
  input: CreateNoteInput,
): Promise<Note> {
  const account = input.account.trim();
  const now = new Date();
  const note: Note = {
    noteId: crypto.randomUUID(),
    account,
    accountId: slugifyAccount(account),
    text: input.text.trim(),
    type: input.type,
    createdAt: now.toISOString(),
  };

  if (input.followUpDate !== undefined) {
    note.followUpDate = input.followUpDate;
  }

  const key = primaryKey(scope, note);
  await kv.put(key, JSON.stringify(note));
  await kv.put(indexKey(scope, note.noteId), key);

  return note;
}

/** Load a note by id, or null when it does not exist in this scope. */
export async function getNote(
  kv: KVNamespace,
  scope: NoteScope,
  noteId: string,
): Promise<Note | null> {
  const key = await kv.get(indexKey(scope, noteId));
  if (key === null) return null;

  const raw = await kv.get(key);
  if (raw === null) return null;

  return NoteSchema.parse(JSON.parse(raw));
}

export interface ListNotesQuery {
  account?: string;
  keyword?: string;
  limit: number;
  /** Number of newest-matching notes to skip before collecting this page. */
  offset: number;
}

/**
 * List notes newest-first, one page at a time. When `account` is provided, the
 * KV prefix scan walks only that account's notes. A keyword filter is applied
 * to text and account.
 *
 * Pagination is offset-based: `offset` newest matching notes are skipped and up
 * to `limit` are returned. KV lists keys newest-first (the inverted timestamp
 * is embedded in the key), so a prefix scan yields the right order without
 * loading every note.
 */
export async function listNotes(
  kv: KVNamespace,
  scope: NoteScope,
  query: ListNotesQuery,
): Promise<Note[]> {
  const scoped = `${noteScopePrefix(scope)}${NOTE_PREFIX}`;
  const prefix =
    query.account !== undefined
      ? `${scoped}${slugifyAccount(query.account)}:`
      : scoped;
  const keyword = query.keyword?.trim().toLowerCase();
  // Collect enough notes to satisfy offset + limit, bounded so an unfiltered
  // scan across every account cannot walk the whole namespace.
  const target = query.offset + query.limit;
  const scanCap = query.account !== undefined ? target : 500;

  const notes: Note[] = [];
  let cursor: string | undefined;
  let done = false;

  do {
    const page = await kv.list({ prefix, cursor });
    const values = await Promise.all(page.keys.map((k) => kv.get(k.name)));

    for (let i = 0; i < page.keys.length; i += 1) {
      const raw = values[i];
      if (raw === null) continue;

      let note: Note;
      try {
        note = NoteSchema.parse(JSON.parse(raw));
      } catch {
        continue;
      }

      if (keyword !== undefined) {
        const haystack = `${note.text} ${note.account}`.toLowerCase();
        if (!haystack.includes(keyword)) continue;
      }

      notes.push(note);

      if (notes.length >= scanCap) {
        done = true;
        break;
      }
    }

    if (done || page.list_complete) break;
    cursor = page.cursor;
    if (cursor === undefined || cursor === "") break;
  } while (true);

  if (query.account === undefined) {
    notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  return notes.slice(query.offset, query.offset + query.limit);
}

/**
 * Delete a note by id and return the note that was removed, so a mistaken call
 * is visible to the model and the rep. Returns null when it did not exist.
 */
export async function deleteNote(
  kv: KVNamespace,
  scope: NoteScope,
  noteId: string,
): Promise<Note | null> {
  const key = await kv.get(indexKey(scope, noteId));
  if (key === null) return null;

  const raw = await kv.get(key);
  if (raw === null) {
    await kv.delete(indexKey(scope, noteId));
    return null;
  }

  await kv.delete(key);
  await kv.delete(indexKey(scope, noteId));

  return NoteSchema.parse(JSON.parse(raw));
}
