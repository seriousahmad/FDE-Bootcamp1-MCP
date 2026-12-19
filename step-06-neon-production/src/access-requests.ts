/**
 * Employee access requests.
 *
 * An employee never creates a company of their own: they apply to join an
 * existing company by naming one of its admins. A one-time token is emailed to
 * that admin, who approves or rejects. Until approval the employee's MCP
 * requests are refused; a rejected employee stays blocked.
 */

export type ApprovalStatus = "pending" | "approved" | "rejected";

export interface AdminAccount {
  email: string;
  organizationId: string;
}

export interface AccessRequest {
  id: string;
  email: string;
  name: string;
  userId: string | null;
  organizationId: string;
  adminEmail: string;
  status: ApprovalStatus;
  token: string;
  expiresAt: string;
  createdAt: string;
  decidedAt: string | null;
}

const APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;

function randomToken(): string {
  return (
    crypto.randomUUID().replaceAll("-", "") +
    crypto.randomUUID().replaceAll("-", "")
  );
}

/** The company admin the employee named, or null when no such admin exists. */
export async function findAdminByEmail(
  db: D1Database,
  email: string,
): Promise<AdminAccount | null> {
  const row = await db
    .prepare(
      `SELECT u."email" AS email, m."organizationId" AS organizationId
       FROM "user" u
       JOIN "member" m ON m."userId" = u."id"
       WHERE lower(u."email") = lower(?) AND m."role" = 'admin'
       ORDER BY m."createdAt"
       LIMIT 1`,
    )
    .bind(email)
    .first<AdminAccount>();

  return row ?? null;
}

/** Whether an account already exists for this email address. */
export async function userExistsByEmail(
  db: D1Database,
  email: string,
): Promise<boolean> {
  const row = await db
    .prepare(`SELECT 1 AS ok FROM "user" WHERE lower("email") = lower(?) LIMIT 1`)
    .bind(email)
    .first<{ ok: number }>();
  return row !== null;
}

/** Inserts a pending request and returns it (token included). */
export async function createAccessRequest(
  db: D1Database,
  input: {
    email: string;
    name: string;
    organizationId: string;
    adminEmail: string;
  },
): Promise<AccessRequest> {
  const now = new Date();
  const request: AccessRequest = {
    id: crypto.randomUUID(),
    email: input.email,
    name: input.name,
    userId: null,
    organizationId: input.organizationId,
    adminEmail: input.adminEmail,
    status: "pending",
    token: randomToken(),
    expiresAt: new Date(now.getTime() + APPROVAL_TTL_MS).toISOString(),
    createdAt: now.toISOString(),
    decidedAt: null,
  };

  await db
    .prepare(
      `INSERT INTO "accessRequest"
         ("id", "email", "name", "userId", "organizationId", "adminEmail",
          "status", "token", "expiresAt", "createdAt", "decidedAt")
       VALUES (?, ?, ?, NULL, ?, ?, 'pending', ?, ?, ?, NULL)`,
    )
    .bind(
      request.id,
      request.email,
      request.name,
      request.organizationId,
      request.adminEmail,
      request.token,
      request.expiresAt,
      request.createdAt,
    )
    .run();

  return request;
}

/**
 * Links the freshly created employee account to its pending request and adds
 * them to the admin's company as a plain member.
 */
export async function bindRequestToUser(
  db: D1Database,
  requestId: string,
  userId: string,
): Promise<void> {
  await db.batch([
    db
      .prepare(`UPDATE "accessRequest" SET "userId" = ? WHERE "id" = ?`)
      .bind(userId, requestId),
    db
      .prepare(
        `INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt")
         SELECT ?, "organizationId", ?, 'member', ?
         FROM "accessRequest" WHERE "id" = ?`,
      )
      .bind(crypto.randomUUID(), userId, new Date().toISOString(), requestId),
  ]);
}

/** Removes any half-created request when account creation fails. */
export async function deleteAccessRequest(
  db: D1Database,
  requestId: string,
): Promise<void> {
  await db
    .prepare(`DELETE FROM "accessRequest" WHERE "id" = ?`)
    .bind(requestId)
    .run();
}

/** Looks a request up by its one-time approval token. */
export async function findRequestByToken(
  db: D1Database,
  token: string,
): Promise<AccessRequest | null> {
  const row = await db
    .prepare(`SELECT * FROM "accessRequest" WHERE "token" = ? LIMIT 1`)
    .bind(token)
    .first<AccessRequest>();
  return row ?? null;
}

/**
 * Consumes the one-time token and records the decision. Returns the request
 * that was decided, or null when the token was already used or expired.
 */
export async function decideAccessRequest(
  db: D1Database,
  token: string,
  decision: "approve" | "reject",
): Promise<AccessRequest | null> {
  const request = await findRequestByToken(db, token);
  if (request === null) return null;
  if (request.status !== "pending") return null;
  if (Date.parse(request.expiresAt) <= Date.now()) return null;

  const status: ApprovalStatus =
    decision === "approve" ? "approved" : "rejected";
  const result = await db
    .prepare(
      `UPDATE "accessRequest"
       SET "status" = ?, "token" = ?, "decidedAt" = ?
       WHERE "id" = ? AND "status" = 'pending'`,
    )
    .bind(status, `used-${request.id}`, new Date().toISOString(), request.id)
    .run();

  if (result.meta.changes === 0) return null;

  if (status === "rejected" && request.userId !== null) {
    await db
      .prepare(
        `DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?`,
      )
      .bind(request.organizationId, request.userId)
      .run();
  }

  return { ...request, status, decidedAt: new Date().toISOString() };
}

/** The latest approval status for an employee account, if they applied. */
export async function latestApprovalStatus(
  db: D1Database,
  userId: string,
): Promise<ApprovalStatus | null> {
  const row = await db
    .prepare(
      `SELECT "status" FROM "accessRequest"
       WHERE "userId" = ?
       ORDER BY "createdAt" DESC
       LIMIT 1`,
    )
    .bind(userId)
    .first<{ status: ApprovalStatus }>();
  return row?.status ?? null;
}
