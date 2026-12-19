import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

function createServer() {
  const server = new McpServer({
    name: "learn-mcp-step-01",
    version: "1.0.0",
  });

  server.registerTool(
    "greet",
    {
      title: "Greet",
      description: "Greet someone by name.",
      inputSchema: z.object({
        name: z.string().describe("The name of the person to greet."),
      }),
    },
    async ({ name }) => ({
      content: [{ type: "text", text: `Hello, ${name}!` }],
    }),
  );

  server.registerTool(
    "get_time",
    {
      title: "Get current time",
      description:
        "Return the current time, optionally in a specific IANA timezone.",
      inputSchema: z.object({
        timezone: z
          .string()
          .optional()
          .describe(
            'IANA timezone such as "Asia/Karachi". Defaults to "UTC".',
          ),
      }),
    },
    async ({ timezone }) => {
      const timeZone = timezone ?? "UTC";

      try {
        const text = new Intl.DateTimeFormat("en-US", {
          timeZone,
          dateStyle: "full",
          timeStyle: "long",
        }).format(new Date());

        return { content: [{ type: "text", text }] };
      } catch {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Invalid timezone "${timeZone}". Use an IANA timezone such as "Asia/Karachi".`,
            },
          ],
        };
      }
    },
  );

  return server;
}

const handler = createMcpHandler(createServer);

export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname !== "/mcp") {
      return new Response("Not Found", { status: 404 });
    }

    return handler(request, env, ctx);
  },
} satisfies ExportedHandler;
