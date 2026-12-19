
https://learn-mcp-step-04.448631.workers.dev/mcp

What I learned: Better Auth plugins (mcp, cimd, jwt, organization) configure the OAuth server and JWT tokens, and customAccessTokenClaims adds the org_id claim to every access token.

What was hard and how I got past it: Resolving the user's request context (userId, organizationId, role) per MCP request from the verified token + D1 member table was tricky because the approval gate must be checked before the membership lookup. I fixed it by reordering the checks in resolveRequestContext to first check the latest approval status, then require org_id and membership.

What I will learn next on my own: I will explore how to add an employee sign-up approval flow — employees request access via /request-access, admins approve via one-time email link, and pending/rejected states gate MCP calls until resolved.