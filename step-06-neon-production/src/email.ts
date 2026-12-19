/**
 * Approval email delivery.
 *
 * Uses Resend when `RESEND_API_KEY` is configured. Without it (local dev and
 * this bootcamp deployment) the email is written to the Worker log instead of
 * being dropped, so the admin link can still be picked up from `wrangler tail`.
 */

const DEFAULT_FROM = "Mr. Stockroom Notes <onboarding@resend.dev>";

export interface ApprovalEmail {
  to: string;
  employeeName: string;
  employeeEmail: string;
  companyOrganizationId: string;
  approvalUrl: string;
}

export function approvalEmailText(email: ApprovalEmail): string {
  return [
    `${email.employeeName} <${email.employeeEmail}> asked to join your company on Mr. Stockroom Notes.`,
    "",
    "Approve or reject the request here (link expires in 24 hours, single use):",
    email.approvalUrl,
    "",
    "If you were not expecting this, ignore this email — the employee cannot",
    "connect until you approve.",
  ].join("\n");
}

/** Sends the admin approval email; logs it when no provider is configured. */
export async function sendApprovalEmail(
  env: Env,
  email: ApprovalEmail,
): Promise<void> {
  const subject = `Employee access request from ${email.employeeEmail}`;
  const text = approvalEmailText(email);

  if (env.RESEND_API_KEY === undefined) {
    console.log(
      `[approval-email] to=${email.to} subject="${subject}"\n${text}`,
    );
    return;
  }

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.APPROVAL_EMAIL_FROM ?? DEFAULT_FROM,
      to: [email.to],
      subject,
      text,
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(
      `Resend rejected the approval email (${response.status}): ${detail}`,
    );
  }
}
