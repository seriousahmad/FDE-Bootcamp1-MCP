// zod must be initialised before the MCP SDK import: the SDK's schemas run at
// module load and zod's re-export entries are side-effect-free, so esbuild can
// otherwise drop the init call and crash with "ZodLazy is not a constructor"
// (oven-sh/bun#31586). The real use keeps the import from being tree-shaken.
import { z } from "zod";
void z.string();

import { McpServer } from "@modelcontextprotocol/server";
import {
  createMcpHandler,
  type StatelessMcpHandler,
} from "agents/mcp/server";
import { requireMcpAuth } from "@better-auth/mcp";
import {
  type RequestContext,
  resolveRequestContext,
} from "./access";
import {
  handleAccessRequest,
  handleApprovalDecision,
  handleApprovalPage,
} from "./access-request-handler";
import { requestAccessPage } from "./approval-pages";
import { consentPage, signInPage } from "./auth-pages";
import { getAuth, mcpResource } from "./auth";
import { registerBadNotesTool } from "./bad-tool";
import { registerBusinessTools } from "./business-tools";
import { registerMembershipTools } from "./membership-tools";
import { registerNoteResources } from "./note-resources";
import { registerSummarizeNotesPrompt } from "./note-prompts";
import { registerNotesTools } from "./notes-tools";

function createServer(
  env: Env,
  notify: { resourcesChanged(): void },
  context: RequestContext,
) {
  const server = new McpServer({
    name: "mr-stockroom-notes",
    version: "1.0.0",
  });

  // ENABLE_BAD_TOOL is an A/B switch: the bad demo tool replaces the good set.
  // Live deployments leave it unset, so only the good toolset is exposed.
  // Resources and the summarize prompt are registered only with the good
  // toolset: their instructions tell the model to call `list_notes`, which
  // does not exist while the bad tool is swapped in.
  if (env.ENABLE_BAD_TOOL === "true") {
    registerBadNotesTool(server, env.NOTES, context);
  } else {
    registerNotesTools(server, env.NOTES, context, () =>
      notify.resourcesChanged(),
    );
    registerNoteResources(server, env.NOTES, context);
    registerMembershipTools(server, env.DB, context);
    registerBusinessTools(server, env, context);
    registerSummarizeNotesPrompt(server);
  }

  return server;
}

function grantedScopes(claims: unknown): string[] {
  if (typeof claims !== "object" || claims === null) return [];

  const scope = (claims as { scope?: unknown }).scope;
  if (typeof scope === "string") {
    return scope.split(" ").filter((value) => value.length > 0);
  }
  if (Array.isArray(scope)) {
    return scope.filter((value): value is string => typeof value === "string");
  }
  return [];
}

function bearerToken(request: Request): string {
  return (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
}

// One handler for the Worker's lifetime, not one per request.
//
// The Agents wrapper discards `env` (the factory receives only the request
// context), so the factory closes over the env of the first /mcp request.
// Env bindings are stable for the lifetime of an isolate, so every later
// request in that isolate gets the same KV namespace.
//
// Sharing the handler is what makes the list-changed notification work:
// `subscriptions/listen` streams subscribe to this handler's in-process bus,
// and `notify.resourcesChanged()` publishes onto that same bus. A fresh
// handler per request would give each request its own bus, so a notification
// fired from a create/delete request could never reach a listener opened on
// another request. Notifications therefore only reach clients holding an
// open `subscriptions/listen` stream on this handler (same isolate) — fine
// for this step, where both curl commands in the demo run against one local
// `npm run dev` process. A multi-isolate deployment would need the SDK's
// shared `bus` option over external pub/sub, which the Agents wrapper does
// not expose.
let handler: StatelessMcpHandler | undefined;
let handlerEnv: Env | undefined;

/**
 * The Worker's single shared handler (created on first use).
 *
 * Exported so tests can drive `subscriptions/listen` and a mutating tool
 * call through this exact wiring in one execution context — vitest's
 * `SELF.fetch` gives every request its own workerd I/O context, and a
 * stream opened by one request cannot be written to from another in that
 * harness (real `wrangler dev` and production allow it; the two-curl demo
 * in the README exercises that path).
 */
export function getHandler(env: Env): StatelessMcpHandler {
  handlerEnv ??= env;
  handler ??= createMcpHandler(
    // The factory runs once per MCP request and receives the AuthInfo this
    // Worker attached in `fetch` below, so each server instance is built for
    // the verified caller's company + user rather than sharing one scope.
    (ctx) => {
      const context = ctx.authInfo?.extra?.requestContext;
      if (!isRequestContext(context)) {
        throw new Error("MCP request is missing the verified request context");
      }
      return createServer(
        handlerEnv!,
        { resourcesChanged: () => handler?.notify.resourcesChanged() },
        context,
      );
    },
    {
      onerror: (error: unknown) =>
        console.error("mcp handler error:", error),
      // Browser MCP clients (ChatGPT connectors, claude.ai) send cross-origin
      // requests; without this the wrapper answers 403 "Invalid Origin" to
      // their preflights. Access is enforced by the bearer token in
      // `requireMcpAuth`, not the Origin header (which a non-browser client
      // can omit or forge), so accept any Origin here.
      allowedOriginHostnames: "*",
      // Default allow-list plus the beta headers the Anthropic/OpenAI web
      // clients send, so their CORS preflights pass.
      corsOptions: {
        headers:
          "Content-Type, Accept, Authorization, mcp-session-id, MCP-Protocol-Version, Mcp-Method, Mcp-Name, anthropic-beta, openai-beta",
      },
    },
  );
  return handler;
}

function isRequestContext(value: unknown): value is RequestContext {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as RequestContext).userId === "string" &&
    typeof (value as RequestContext).organizationId === "string"
  );
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Better Auth serves two route families:
    // - /api/auth/* — OAuth 2.1 endpoints (/oauth2/authorize, /oauth2/token,
    //   /oauth2/register, /oauth2/userinfo, /jwks, sign-in + callbacks)
    // - /.well-known/* — the discovery documents MCP clients fetch before
    //   connecting (RFC 9728 protected-resource metadata, RFC 8414 / OIDC
    //   authorization-server metadata). The mcp() plugin answers them from
    //   inside the auth handler's onRequest hook, keyed on the raw path.
    if (url.pathname === "/api/auth" || url.pathname.startsWith("/api/auth/")) {
      return getAuth(env).handler(request);
    }

    if (
      url.pathname === "/.well-known" ||
      url.pathname.startsWith("/.well-known/")
    ) {
      const response = await getAuth(env).handler(request);
      // Discovery is fetched cross-origin by connector UIs without
      // credentials (claude.ai, chatgpt.com), so the metadata responses
      // need a permissive CORS header to be readable there.
      const headers = new Headers(response.headers);
      headers.set("Access-Control-Allow-Origin", "*");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }

    if (url.pathname === "/sign-in" && request.method === "GET") {
      return signInPage();
    }

    if (url.pathname === "/consent" && request.method === "GET") {
      return consentPage();
    }

    // Employee onboarding: request access (form + API) and the admin's
    // one-time approval link. These routes never issue an MCP token.
    if (url.pathname === "/request-access") {
      if (request.method === "GET") return requestAccessPage();
      if (request.method === "POST") return handleAccessRequest(env, request);
      return new Response("Method Not Allowed", { status: 405 });
    }

    if (url.pathname === "/approve") {
      if (request.method === "GET") return handleApprovalPage(env, url);
      if (request.method === "POST") {
        return handleApprovalDecision(env, request);
      }
      return new Response("Method Not Allowed", { status: 405 });
    }

    if (url.pathname !== "/mcp" && url.pathname !== "/") {
      return new Response("Not Found", { status: 404 });
    }

    let normalized = request;

    // Serve the MCP endpoint on "/" as well: connector dialogs (claude.ai)
    // and users often paste the bare worker URL, and a 404 there reads as
    // "Couldn't find an MCP server at this URL". Rewrite the URL to /mcp
    // because the Agents wrapper routes strictly on pathname.
    if (url.pathname === "/") {
      const target = new URL(request.url);
      target.pathname = "/mcp";
      normalized = new Request(target.toString(), {
        method: request.method,
        headers: request.headers,
        body:
          request.method === "GET" || request.method === "HEAD"
            ? null
            : request.body,
        redirect: request.redirect,
      });
    }

    // The MCP transport requires POSTs to carry an Accept header that names
    // both application/json and text/event-stream (406 otherwise). Connector
    // probes sometimes send only application/json, */*, or no Accept at all,
    // so normalize the header before handing the request to the SDK.
    if (normalized.method === "POST") {
      const accept = normalized.headers.get("accept") ?? "";
      const missing: string[] = [];
      if (!accept.includes("application/json")) missing.push("application/json");
      if (!accept.includes("text/event-stream")) {
        missing.push("text/event-stream");
      }
      if (missing.length > 0) {
        const headers = new Headers(normalized.headers);
        headers.set(
          "accept",
          [accept, ...missing].filter(Boolean).join(", "),
        );
        normalized = new Request(normalized, { headers });
      }
    }

    // CORS preflights carry no credentials; they must reach the MCP handler's
    // CORS layer untouched or browser-based clients fail before sign-in.
    if (normalized.method === "OPTIONS") {
      return getHandler(env)(normalized, env, ctx);
    }

    // Every MCP request must present an OAuth access token issued by this
    // server for the /mcp resource. Unauthenticated requests are answered with
    // a 401 carrying the RFC 9728 `resource_metadata` challenge — that 401 is
    // what makes Claude and ChatGPT start their sign-in flow on connect.
    //
    // The verified claims are the only source of identity: the company comes
    // from the token (`org_id`) and the role is read from the membership table
    // per request, then passed to the handler through AuthInfo so the server
    // factory can scope every tool/resource. Tool arguments never choose a
    // user or company.
    //
    // The inner handler is stateless per request: each call constructs a fresh
    // McpServer from the factory; only the change-event bus is shared.
    const respond = requireMcpAuth(
      getAuth(env),
      async (request, claims) => {
        const context = await resolveRequestContext(env, claims);
        if (context === null) {
          return new Response(
            "No company membership is associated with this account.",
            { status: 403 },
          );
        }
        if (context.approval === "pending") {
          return new Response(
            "Your access request is awaiting approval from your company admin.",
            { status: 403 },
          );
        }
        if (context.approval === "rejected") {
          return new Response(
            "Your access request was rejected by your company admin.",
            { status: 403 },
          );
        }

        return getHandler(env).fetch(request, {
          authInfo: {
            token: bearerToken(request),
            clientId:
              typeof claims.azp === "string"
                ? claims.azp
                : typeof claims.client_id === "string"
                  ? claims.client_id
                  : "",
            scopes: grantedScopes(claims),
            expiresAt:
              typeof claims.exp === "number" ? claims.exp : undefined,
            extra: { requestContext: context },
          },
        });
      },
      { resource: mcpResource(env) },
    );
    return respond(normalized);
  },
} satisfies ExportedHandler<Env>;
