import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { registerBadNotesTool } from "./bad-tool";
import { registerNotesTools } from "./notes-tools";

function createServer(env: Env) {
  const server = new McpServer({
    name: "mr-stockroom-notes",
    version: "1.0.0",
  });

  // ENABLE_BAD_TOOL is an A/B switch: the bad demo tool replaces the good set.
  // Live deployments leave it unset, so only the four good tools are exposed.
  if (env.ENABLE_BAD_TOOL === "true") {
    registerBadNotesTool(server, env.NOTES);
  } else {
    registerNotesTools(server, env.NOTES);
  }

  return server;
}

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }

    // The Agents handler discards `env`, so build the handler per request and
    // close over `env.NOTES`. Stateless: no data lives between requests.
    const handler = createMcpHandler(() => createServer(env));
    return handler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
