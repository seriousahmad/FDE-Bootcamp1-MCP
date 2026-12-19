import { getAuth, mcpOrigin } from "./auth";
import { approvalMessagePage, approvalPage } from "./approval-pages";
import {
  bindRequestToUser,
  createAccessRequest,
  decideAccessRequest,
  deleteAccessRequest,
  findAdminByEmail,
  findRequestByToken,
  userExistsByEmail,
} from "./access-requests";
import { sendApprovalEmail } from "./email";

const EMAIL_PATTERN = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

interface RequestPayload {
  name: string;
  email: string;
  password: string;
  adminEmail: string;
}

function jsonError(message: string, status: number): Response {
  return Response.json({ message }, { status });
}

function readPayload(value: unknown): RequestPayload | null {
  if (typeof value !== "object" || value === null) return null;
  const body = value as Record<string, unknown>;

  const name = typeof body.name === "string" ? body.name.trim() : "";
  const email =
    typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const password = typeof body.password === "string" ? body.password : "";
  const adminEmail =
    typeof body.adminEmail === "string"
      ? body.adminEmail.trim().toLowerCase()
      : "";

  if (name.length < 1 || name.length > 80) return null;
  if (!EMAIL_PATTERN.test(email) || !EMAIL_PATTERN.test(adminEmail)) return null;
  if (password.length < 8 || password.length > 128) return null;

  return { name, email, password, adminEmail };
}

/**
 * POST /request-access — creates a pending employee account and emails the
 * named company admin a one-time approval link. No session cookie is returned:
 * the employee cannot sign in until the admin approves.
 */
export async function handleAccessRequest(
  env: Env,
  request: Request,
): Promise<Response> {
  let payload: RequestPayload | null;
  try {
    payload = readPayload(await request.json());
  } catch {
    payload = null;
  }
  if (payload === null) {
    return jsonError(
      "Enter your name, a valid email and admin email, and a password of at least 8 characters.",
      400,
    );
  }

  const admin = await findAdminByEmail(env.DB, payload.adminEmail);
  if (admin === null) {
    return jsonError(
      "No company admin account exists for that admin email. Ask your admin to create an admin account first.",
      400,
    );
  }

  if (await userExistsByEmail(env.DB, payload.email)) {
    return jsonError(
      "An account with this email already exists. Sign in instead.",
      409,
    );
  }

  const accessRequest = await createAccessRequest(env.DB, {
    email: payload.email,
    name: payload.name,
    organizationId: admin.organizationId,
    adminEmail: admin.email,
  });

  let userId: string;
  try {
    const auth = getAuth(env);
    const signUp = await auth.api.signUpEmail({
      body: {
        name: payload.name,
        email: payload.email,
        password: payload.password,
      },
    });
    userId = signUp.user.id;
  } catch (error) {
    console.error("employee sign-up failed:", error);
    await deleteAccessRequest(env.DB, accessRequest.id);
    return jsonError(
      "Could not create the employee account. Try again or contact your admin.",
      400,
    );
  }

  await bindRequestToUser(env.DB, accessRequest.id, userId);

  const approvalUrl = new URL("/approve", mcpOrigin(env));
  approvalUrl.searchParams.set("token", accessRequest.token);

  try {
    await sendApprovalEmail(env, {
      to: admin.email,
      employeeName: payload.name,
      employeeEmail: payload.email,
      companyOrganizationId: admin.organizationId,
      approvalUrl: approvalUrl.href,
    });
  } catch (error) {
    // The request is stored and can still be approved from the link in the
    // Worker log; surface the delivery failure so the admin knows to look.
    console.error("failed to send approval email:", error);
    return jsonError(
      "Request saved, but the approval email could not be sent. Ask your admin to check the server logs.",
      502,
    );
  }

  return Response.json({
    ok: true,
    message: `Request sent to ${admin.email}. You can sign in once your admin approves it.`,
  });
}

/** GET /approve?token=… — renders the admin decision page. */
export async function handleApprovalPage(
  env: Env,
  url: URL,
): Promise<Response> {
  const token = url.searchParams.get("token");
  if (token === null || token.length === 0) {
    return approvalMessagePage("Invalid link", "This approval link is incomplete.");
  }

  const request = await findRequestByToken(env.DB, token);
  if (request === null) {
    return approvalMessagePage(
      "Link already used",
      "This approval link has already been used or is invalid.",
    );
  }
  if (request.status !== "pending") {
    return approvalMessagePage(
      "Already decided",
      `This request was already ${request.status}.`,
    );
  }
  if (Date.parse(request.expiresAt) <= Date.now()) {
    return approvalMessagePage(
      "Link expired",
      "This approval link has expired. Ask the employee to request access again.",
    );
  }

  return approvalPage(request);
}

/** POST /approve — consumes the one-time token and records the decision. */
export async function handleApprovalDecision(
  env: Env,
  request: Request,
): Promise<Response> {
  let body: Record<string, unknown> | null = null;
  try {
    body = (await request.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }

  const token = typeof body?.token === "string" ? body.token : "";
  const decision = body?.decision;

  if (token.length === 0 || (decision !== "approve" && decision !== "reject")) {
    return jsonError("Invalid approval request.", 400);
  }

  const decided = await decideAccessRequest(env.DB, token, decision);
  if (decided === null) {
    return jsonError(
      "This link has already been used, expired, or is invalid.",
      409,
    );
  }

  return Response.json({ ok: true, status: decided.status });
}
