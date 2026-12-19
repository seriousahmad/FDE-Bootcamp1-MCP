import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const ENDPOINT = "https://example.com/mcp";
const PROTOCOL_VERSION = "2025-06-18";

const HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": PROTOCOL_VERSION,
};

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  isError?: boolean;
};

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string | null;
  result?: ToolResult;
  error?: { code: number; message: string };
};

function parseMessages(text: string, contentType: string): JsonRpcMessage[] {
  if (contentType.includes("text/event-stream")) {
    const events: string[] = [];
    let data: string[] = [];

    for (const line of text.split(/\r?\n/)) {
      if (line === "") {
        if (data.length > 0) {
          events.push(data.join("\n"));
          data = [];
        }
      } else if (line.startsWith("data:")) {
        data.push(line.slice(5).replace(/^ /, ""));
      }
    }

    if (data.length > 0) {
      events.push(data.join("\n"));
    }

    return events.map((event) => JSON.parse(event) as JsonRpcMessage);
  }

  return text ? [JSON.parse(text) as JsonRpcMessage] : [];
}

async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ id: JsonRpcMessage["id"]; result?: ToolResult }> {
  const response = await SELF.fetch(ENDPOINT, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });

  expect(response.status).toBe(200);

  const messages = parseMessages(
    await response.text(),
    response.headers.get("content-type") ?? "",
  );
  const message = messages.find(
    (candidate) => candidate && typeof candidate === "object" && "result" in candidate,
  );

  expect(message).toBeDefined();
  return { id: message?.id, result: message?.result };
}

describe("stateless MCP server", () => {
  it("handles 20 concurrent greet calls without mixing inputs", async () => {
    const names = Array.from({ length: 20 }, (_, index) => `User${index + 1}`);

    const responses = await Promise.all(
      names.map((name, index) => callTool(index + 1, "greet", { name })),
    );

    responses.forEach((response, index) => {
      expect(response.id).toBe(index + 1);
      expect(response.result?.content?.[0]?.text).toBe(
        `Hello, ${names[index]}!`,
      );
    });
  });
});
