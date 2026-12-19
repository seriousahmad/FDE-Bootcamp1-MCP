import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { RequestContext } from "./access";
import { listCompanyMembers } from "./membership";

export const listCompanyMembersOutput = z.object({
  organizationId: z.string(),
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
        "List everyone in the signed-in user's company with their role and email. Admin-only. Takes no arguments; the company comes from the user's signed-in account, not from the caller.",
      outputSchema: listCompanyMembersOutput,
      annotations: READ_ONLY,
    },
    async () => {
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
        const members = await listCompanyMembers(db, context.organizationId);
        return {
          content: [
            {
              type: "text" as const,
              text: `Company has ${members.length} member(s).`,
            },
            ...members.map((member) => ({
              type: "text" as const,
              text: `${member.name} <${member.email}> — ${member.role}`,
            })),
          ],
          structuredContent: {
            organizationId: context.organizationId,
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
