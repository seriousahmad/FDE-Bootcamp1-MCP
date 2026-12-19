
https://learn-mcp-step-05.448631.workers.dev/mcp

I learned how MCP, Better Auth, and Cloudflare Workers integrate to build a secure, token-scoped API surface. I saw how the OAuth 2.1 flow, CIMD client metadata, and the organization plugin work together to issue tokens with company-scoped claims.

What was hard was understanding how the request context flows from the verified token through `resolveRequestContext` to scope every tool and resource to the user's company — especially the approval gate logic that blocks pending/rejected employees from accessing MCP tools.

I got past it by tracing the code path: from the `/mcp` fetch in `index.ts`, through `requireMcpAuth` and `grantedScopes`, to how `context.organizationId` and `context.role` are derived from the membership table and checked before any tool runs.

I will learn next how the KV note storage scales, especially the inverted timestamp key design in `notes-store.ts`, and how to optimize the `listNotes` KV prefix scan for large numbers of notes per account.