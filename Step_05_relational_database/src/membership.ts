/**
 * Company membership data shared by the per-request access context and the
 * admin-only `list_company_members` tool.
 */

export interface Membership {
  organizationId: string;
  role: string;
}

export interface CompanyMember {
  userId: string;
  name: string;
  email: string;
  role: string;
}

/** The user's membership in one company, or null if they are not a member. */
export async function getMembership(
  db: D1Database,
  userId: string,
  organizationId: string,
): Promise<Membership | null> {
  const row = await db
    .prepare(
      `SELECT "organizationId", "role"
       FROM "member"
       WHERE "userId" = ? AND "organizationId" = ?
       LIMIT 1`,
    )
    .bind(userId, organizationId)
    .first<Membership>();

  return row ?? null;
}

/** Everyone in the company, admins first, then by name. */
export async function listCompanyMembers(
  db: D1Database,
  organizationId: string,
): Promise<CompanyMember[]> {
  const { results } = await db
    .prepare(
      `SELECT m."userId" AS userId,
              u."name" AS name,
              u."email" AS email,
              m."role" AS role
       FROM "member" m
       JOIN "user" u ON u."id" = m."userId"
       WHERE m."organizationId" = ?
       ORDER BY m."role" = 'admin' DESC, u."name" COLLATE NOCASE`,
    )
    .bind(organizationId)
    .all<CompanyMember>();

  return results;
}
