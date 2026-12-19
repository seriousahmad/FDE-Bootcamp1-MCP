import { McpServer } from "@modelcontextprotocol/server";
import {
  createMcpHandler,
  type StatelessMcpHandler,
} from "agents/mcp/server";
import { registerBadNotesTool } from "./bad-tool";
import { registerNoteResources } from "./note-resources";
import { registerSummarizeNotesPrompt } from "./note-prompts";
import { registerNotesTools } from "./notes-tools";

function createServer(env: Env, notify: { resourcesChanged(): void }) {
  const server = new McpServer({
    name: "mr-stockroom-notes",
    version: "1.0.0",
  });

  // ENABLE_BAD_TOOL is an A/B switch: the bad demo tool replaces the good set.
  // Live deployments leave it unset, so only the four good tools are exposed.
  // Resources and the summarize prompt are registered only with the good
  // toolset: their instructions tell the model to call `list_notes`, which
  // does not exist while the bad tool is swapped in.
  if (env.ENABLE_BAD_TOOL === "true") {
    registerBadNotesTool(server, env.NOTES);
  } else {
    registerNotesTools(server, env.NOTES, () => notify.resourcesChanged());
    registerNoteResources(server, env.NOTES);
    registerSummarizeNotesPrompt(server);
  }

  return server;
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
    () =>
      createServer(handlerEnv!, {
        resourcesChanged: () => handler?.notify.resourcesChanged(),
      }),
    {
      onerror: (error: unknown) =>
        console.error("mcp handler error:", error),
      // Browser MCP clients (ChatGPT connectors, claude.ai) send cross-origin
      // requests; without this the wrapper answers 403 "Invalid Origin" to
      // their preflights. The server has no auth, so an origin allowlist
      // would add nothing — accept any Origin.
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

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);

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

    // The handler is stateless per request: each call constructs a fresh
    // McpServer from the factory; only the change-event bus is shared.
    return getHandler(env)(normalized, env, ctx);
  },
} satisfies ExportedHandler<Env>;
