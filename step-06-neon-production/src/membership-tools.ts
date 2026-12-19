import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { RequestContext } from "./access";
import { listCompanyMembers } from "./membership";

export const listCompanyMembersInput = z.strictObject({
  limit: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(50)
    .describe("Maximum members to return (1-100). Defaults to 50."),
  offset: z
    .number()
    .int()
    .min(0)
    .default(0)
    .describe(
      "Number of members to skip before this page. Use the previous response's next_offset to fetch the next page.",
    ),
});

export const listCompanyMembersOutput = z.object({
  organizationId: z.string(),
  total: z.number().int(),
  offset: z.number().int(),
  has_more: z.boolean(),
  next_offset: z.number().int().nullable(),
  members: z.array(
    z.object({
      userId: z.string(),
      name: z.string(),
      email: z.string(),
      role: z.string(),
    }),
  ),
});

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

/**
 * Admin-only tool: lists the people in the company the caller's token was
 * issued for. The role is looked up from the membership table on every
 * request, so demoting a member takes effect immediately.
 */
export function registerMembershipTools(
  server: McpServer,
  db: D1Database,
  context: RequestContext,
): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List everyone in the signed-in user's company with their role and email. Admin-only. Paginated: pass limit/offset; the previous response's next_offset fetches the next page. The company comes from the user's signed-in account, not from the caller.",
      inputSchema: listCompanyMembersInput,
      outputSchema: listCompanyMembersOutput,
      annotations: READ_ONLY,
    },
    async ({ limit, offset }) => {
      if (context.role !== "admin") {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: `Forbidden (403): list_company_members requires the "admin" role in this company. Your role is ${context.role ?? "none"}.`,
            },
          ],
        };
      }

      try {
        const { members, total } = await listCompanyMembers(
          db,
          context.organizationId,
          { limit, offset },
        );
        const hasMore = offset + members.length < total;
        return {
          content: [
            {
              type: "text" as const,
              text: `Company has ${total} member(s); showing ${members.length} from offset ${offset}${
                hasMore ? " (more available)" : ""
              }.`,
            },
            ...members.map((member) => ({
              type: "text" as const,
              text: `${member.name} <${member.email}> — ${member.role}`,
            })),
          ],
          structuredContent: {
            organizationId: context.organizationId,
            total,
            offset,
            has_more: hasMore,
            next_offset: hasMore ? offset + members.length : null,
            members,
          },
        };
      } catch {
        return {
          isError: true as const,
          content: [
            {
              type: "text" as const,
              text: "Could not read company members from storage. Try again; if it keeps failing, tell the rep the member service is unavailable.",
            },
          ],
        };
      }
    },
  );
}
