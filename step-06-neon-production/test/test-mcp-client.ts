import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/server";
import type { RequestContext } from "../src/access";
import { registerBusinessTools } from "../src/business-tools";

export interface BusinessToolResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
}

export interface BusinessToolClient {
  callTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<BusinessToolResult>;
  close(): Promise<void>;
}

/**
 * In-process MCP client wired to the real registerBusinessTools handlers.
 * Lets tests act as any company (and pass an env with an owner connection
 * string) without going through OAuth or the HTTP transport.
 */
export async function createBusinessToolClient(
  env: Env,
  organizationId: string,
): Promise<BusinessToolClient> {
  const server = new McpServer({ name: "test-business", version: "1.0.0" });
  const context: RequestContext = {
    userId: "test-user",
    organizationId,
    role: "admin",
    approval: null,
  };
  registerBusinessTools(server, env, context);

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport as never),
    client.connect(clientTransport),
  ]);

  return {
    async callTool(name, args) {
      const result = await client.callTool({ name, arguments: args });
      return result as unknown as BusinessToolResult;
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}
