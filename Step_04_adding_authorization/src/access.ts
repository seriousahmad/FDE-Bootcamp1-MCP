import {
  latestApprovalStatus,
  type ApprovalStatus,
} from "./access-requests";
import { getMembership } from "./membership";

/**
 * Scope every authenticated MCP request runs in. Derived from the *verified*
 * access token (company) plus the membership table (role) — never from tool
 * arguments, so a caller cannot name a user or company they do not own.
 */
export interface RequestContext {
  userId: string;
  organizationId: string;
  /** Current role from the membership table; null if the user has none. */
  role: string | null;
  /**
   * Employee approval state: null for admins and for members that never went
   * through the access-request gate, otherwise the latest request's status.
   */
  approval: ApprovalStatus | null;
}

export interface AccessTokenClaims {
  sub?: unknown;
  org_id?: unknown;
}

/**
 * Resolves the request scope from the verified token and looks the role up
 * fresh, so a role change or removal applies on the member's next call without
 * reissuing their token.
 *
 * The approval gate is checked before the membership row and before the
 * company claim is required: a rejected employee has neither a company nor a
 * membership, but must still receive the explicit "rejected" answer.
 */
export async function resolveRequestContext(
  env: Env,
  claims: AccessTokenClaims,
): Promise<RequestContext | null> {
  const userId =
    typeof claims.sub === "string" && claims.sub.length > 0
      ? claims.sub
      : null;
  if (userId === null) return null;

  const organizationId =
    typeof claims.org_id === "string" && claims.org_id.length > 0
      ? claims.org_id
      : null;

  const approval = await latestApprovalStatus(env.DB, userId);

  if (approval === "pending" || approval === "rejected") {
    return { userId, organizationId: organizationId ?? "", role: null, approval };
  }

  if (organizationId === null) return null;

  const membership = await getMembership(env.DB, userId, organizationId);
  if (membership === null) return null;

  return { userId, organizationId, role: membership.role, approval };
}
