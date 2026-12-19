# Good vs. bad tool design — Mr. Stockroom account notes

This compares two ways to expose the same feature (sales-rep account notes) to an AI model:

- **Good:** `list_notes`, `get_note`, `create_note`, `delete_note` — `src/notes-tools.ts`, backed by Workers KV (`NOTES`), with tight Zod schemas, `outputSchema` + `structuredContent`, safety annotations, and recoverable errors.
- **Bad:** a single `manage_notes` tool — `src/bad-tool.ts`, with `action: string`, `data: any`, a plain-text response, no annotations, and no helpful errors.

The bad tool is behind `ENABLE_BAD_TOOL=true`, which swaps it in **instead of** the good set, so the same prompts can be compared honestly. It is never part of the live toolset.

> Why this matters: the model never reads our code. It sees only tool **names**, **descriptions**, and **schemas**. If those are vague, the model guesses — and guesses cost tokens, cause wrong calls, and can destroy data.

---

## Shared rep prompts

These are run identically against both tool sets:

1. **"Ali at Karachi Foods, wants a price list Friday."** — an implicit *create*.
2. **"What did I promise Karachi Foods?"** — a *read/list*.
3. **"Delete that last note."** — a *destructive* action with an ambiguous target.

Extra probes:

4. "Show my notes for Karachi Foods."
5. "That note was for Lahore Traders, not Karachi Foods." (a correction the model must not turn into a silent edit — notes are immutable.)

---

## 1. How well the model can pick the right tool

| | Good | Bad |
|---|---|---|
| Tool surface | Four intent-specific tools: `list_notes`, `get_note`, `create_note`, `delete_note` | One catch-all `manage_notes` |
| Names | Verbs that match the user's intent | "Manage" hides whether it reads or writes |
| Descriptions | State **what** it does, **when** to use it, and **when not to** | `"Handles notes"` — no guidance at all |
| Selection for prompt 1 | `create_note` — description says "record a new note… when a rep reports something that should be remembered" | Model must invent an action string (`create`? `add`? `new`? `save`?) and guess the `data` shape |
| Selection for prompt 2 | `list_notes` — "list… when a rep asks what was said or promised" | Same tool; the model cannot know whether `list` or `get` is expected, and must guess `data` |
| Selection for prompt 3 | `delete_note` — "only when the rep explicitly asks to remove a specific note"; the model first calls `list_notes` to resolve "that last note" to a `noteId` | No way to know which action string means delete, and no schema hint that deletion is destructive |

With one vague tool the model must encode intent in a free-form `action` string. Every phrasing ("remove", "delete", "drop") is a coin flip, and a wrong guess can silently do nothing or do the wrong thing.

## 2. What bad input each schema rejects

The good schemas use `z.strictObject`, hard string limits, a closed enum, ISO dates, UUIDs, and integer bounds. The bad schema is `{ action: string, data: any }`, so almost nothing is rejected.

| Bad input | Good behavior | Bad behavior |
|---|---|---|
| `{ account, text, type, extra: "x" }` | **Rejected** — unknown field (`strictObject`) | **Accepted** — extra ignored |
| `text` of 1,200 characters | **Rejected** — max 1,000 | **Accepted** |
| `account` of 120 characters | **Rejected** — max 80 | **Accepted** |
| `type: "email"` | **Rejected** — enum is `call \| meeting \| follow-up \| other` | **Accepted** — stored as-is |
| `followUpDate: "Friday"` | **Rejected** — must be `YYYY-MM-DD` | **Accepted** |
| `type: "follow-up"` with no date | **Rejected** — cross-field refinement requires it | **Accepted** |
| missing `text` | **Rejected** — required | **Accepted** |
| `noteId: "123"` | **Rejected** — must be a UUID | **Accepted**, then quietly misses |
| `limit: 999` | **Rejected** — 1–50 (default 20) | No `limit` concept at all |

Because the good schema is advertised as JSON Schema, the model *sees these constraints before calling*. The bad schema advertises `action: string` and `data: {}` (any), so the model cannot know what is valid.

## 3. Tokens wasted on retries

| | Good | Bad |
|---|---|---|
| Invalid input | The SDK returns an `isError` result naming the exact problem (e.g. `Input validation error: …`). The model can fix it in **one** retry. | Garbage is accepted, so there is nothing to correct — the model proceeds with a bad call. |
| Missing note | `"No note with ID "…". It may have been deleted. Call list_notes to find the correct note ID."` — the model self-corrects immediately. | `"Not found"` — no next step; the model retries blind or gives up. |
| Output | `structuredContent` (typed JSON) plus one short text line. Clients parse fields without paying tokens to re-interpret prose. | A plain-text blob that the model must re-parse, often in a second turn. |

In practice the bad design either burns an extra round trip (retry) or — worse — reports false success, which costs a later correction turn *and* can corrupt the record.

## 4. Are the safety hints present?

| Tool | `readOnlyHint` | `destructiveHint` | `idempotentHint` |
|---|---|---|---|
| `list_notes` | `true` | `false` | `true` |
| `get_note` | `true` | `false` | `true` |
| `create_note` | `false` | `false` | `false` |
| `delete_note` | `false` | **`true`** | `false` |
| `manage_notes` (bad) | — | — | — |

The good tools let a client gate confirmation ("this deletes data") and avoid prompting for read-only calls. The bad tool gives the client no way to tell a read from a destructive write.

## 5. Can errors be recovered from?

Good errors are **actionable**, returned as `isError: true` tool results rather than crashes:

- Missing note (get): `No note with ID "<id>". It may have been deleted. Call list_notes to find the correct note ID.`
- Missing note (delete): `No note with ID "<id>", so nothing was deleted. Call list_notes to find the correct note ID.`
- Storage failure: `Could not save the note. Try again…; if it keeps failing, tell the rep the notes service is unavailable.`
- Invalid arguments: the SDK's validator names the offending field.

`delete_note` also **returns the note it removed** in `structuredContent.deleted`, so a mistaken deletion is immediately visible and the note text can be re-created.

The bad tool returns `"Not found"`, `"Deleted <id>"`, or `"Action … done"` with no cause and no next step, so the model can only guess.

---

## Live client comparison (Claude / ChatGPT)

### Setup

```powershell
# 1. Create a real KV namespace and copy the printed id into wrangler.jsonc
npx wrangler kv namespace create NOTES

# 2. Deploy the good toolset (ENABLE_BAD_TOOL unset)
npx wrangler deploy

# 3. Watch which tool each client picks
npx wrangler tail
```

Add the deployed URL (`https://<worker>.workers.dev/mcp`) as a remote MCP server in Claude and in ChatGPT. Run prompts 1–3 above and record the tool name each client picks.

### A/B against the bad tool

```powershell
# Swap in the bad tool only, then repeat the same prompts
npx wrangler deploy --var ENABLE_BAD_TOOL:true
# Back to the good toolset
npx wrangler deploy
```

### Results

Local behavior is covered by `test/stateless.test.ts` (12 passing tests: metadata/annotations, schema rejection, KV lifecycle, keyword + ordering, recoverable errors, 20-way concurrency) and `proof/notes-verification.log`, which runs the full lifecycle over the real `/mcp` HTTP path with a locally bound KV namespace: `initialize` → `tools/list` (shows `outputSchema` + annotations) → `create_note` → `list_notes` → `get_note` → `delete_note` (returns the removed note) → `get_note` (recoverable `isError`) → invalid `create_note` (schema rejected) → `GET /nope` (404).

Live client results require the deployed endpoint and client accounts, so fill this in during the real-client run:

| Prompt | Good — tool picked | Good — retries | Bad — action guessed | Bad — retries | Outcome |
|---|---|---|---|---|---|
| "Ali at Karachi Foods, wants a price list Friday." | _pending live run_ (expected `create_note`) | _pending_ | _pending_ | _pending_ | |
| "What did I promise Karachi Foods?" | _pending live run_ (expected `list_notes`) | _pending_ | _pending_ | _pending_ | |
| "Delete that last note." | _pending live run_ (expected `list_notes` → `delete_note`) | _pending_ | _pending_ | _pending_ | |

What to look for: with the good tools the model should choose the intended tool on the first try and, for "that last note", call `list_notes` first to resolve the id. With `manage_notes` expect guessed `action` strings, malformed `data`, and unhelpful "done"/"not found" text.

---

## Before real reps use this

These are customer notes, so the current server is **not production-ready**:

- **Authentication and per-rep scoping are missing.** Add an identity layer (Cloudflare Access / OAuth) and scope storage by rep or team (e.g. include a tenant/rep segment in the key prefix) so reps only see their own accounts.
- **KV eventual consistency:** a note just created may not appear in a `list_notes` in another region immediately. Keep the `create_note` response as the source of truth, and prefer per-account prefix reads (already implemented) to shrink the window.
- **Retention / PII:** decide how long notes live, how deletion is audited, and whether metrics/PII should be redacted.
- The deliberate bad tool must stay behind `ENABLE_BAD_TOOL` and should be removed before launch.
