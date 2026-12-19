import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * `summarize_notes` is the one ready-made way for a manager to ask for a
 * summary of the week's notes. It is a prompt, not a tool: the client picks
 * it from `prompts/list`, supplies the optional `tag`, and the returned
 * messages tell the model how to gather the notes (the `list_notes` /
 * `get_note` tools and the `note://{id}` resources) before writing the
 * summary.
 */
export const summarizeNotesInput = z.object({
  tag: z
    .string()
    .min(1)
    .max(80)
    .optional()
    .describe(
      'Optional keyword that narrows the summary to matching notes. Matched against note text, e.g. "price list".',
    ),
});

export type SummarizeNotesArgs = z.infer<typeof summarizeNotesInput>;

/** Build the instruction text for the prompt, with or without a tag. */
export function summarizeNotesText(tag?: string): string {
  const scope =
    tag !== undefined
      ? `Summarize this week's notes tagged "${tag}". First call the list_notes tool with the tag as its keyword argument to find matching notes, and read any note you need in full through get_note or the resources/read method with its note://{noteId} URI.`
      : "Summarize this week's account notes. First call the list_notes tool to find the notes, and read any note you need in full through get_note or the resources/read method with its note://{noteId} URI.";

  return `${scope} Then produce a concise summary under 200 words covering key decisions, promises, and follow-ups. Do not invent notes that were not returned.`;
}

export function registerSummarizeNotesPrompt(server: McpServer): void {
  server.registerPrompt(
    "summarize_notes",
    {
      title: "Summarize notes",
      description:
        "Summarize this week's account notes, optionally narrowed to a tag, by reading the notes tools and resources.",
      argsSchema: summarizeNotesInput,
    },
    ({ tag }) => ({
      description:
        tag !== undefined
          ? `Summary of notes tagged "${tag}"`
          : "Summary of this week's notes",
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: summarizeNotesText(tag),
          },
        },
      ],
    }),
  );
}
