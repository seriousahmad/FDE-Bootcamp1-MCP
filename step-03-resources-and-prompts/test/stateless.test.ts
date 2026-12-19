import { SELF, env, reset } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { getHandler } from "../src/index";
import {
  createNoteInput,
  deleteNoteInput,
  getNoteInput,
  listNotesInput,
} from "../src/notes-tools";

const ENDPOINT = "https://example.com/mcp";
const PROTOCOL_VERSION = "2025-06-18";
const MODERN_PROTOCOL_VERSION = "2026-07-28";

const HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": PROTOCOL_VERSION,
};

// `subscriptions/listen` exists only on the 2026-07-28 revision, and modern
// requests must carry the per-request `_meta` envelope (protocolVersion +
// clientCapabilities) or the endpoint answers -32602.
const MODERN_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
};

const ENVELOPE = {
  "io.modelcontextprotocol/protocolVersion": MODERN_PROTOCOL_VERSION,
  "io.modelcontextprotocol/clientCapabilities": {},
};

type ToolResult = {
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: unknown;
  isError?: boolean;
};

type ToolDefinition = {
  name: string;
  description?: string;
  inputSchema?: { required?: string[]; additionalProperties?: boolean };
  outputSchema?: unknown;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
};

type PromptDefinition = {
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
};

type ResourceDefinition = {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
};

type JsonRpcMessage = {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: ToolResult & {
    tools?: ToolDefinition[];
    prompts?: PromptDefinition[];
    resources?: ResourceDefinition[];
    resourceTemplates?: Array<{ uriTemplate: string; name?: string }>;
    messages?: Array<{
      role: string;
      content: { type: string; text?: string };
    }>;
    description?: string;
  };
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

    if (data.length > 0) events.push(data.join("\n"));

    return events.map((event) => JSON.parse(event) as JsonRpcMessage);
  }

  return text ? [JSON.parse(text) as JsonRpcMessage] : [];
}

async function callRpc(
  id: number,
  method: string,
  params: Record<string, unknown>,
): Promise<JsonRpcMessage> {
  const response = await SELF.fetch(ENDPOINT, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });

  expect(response.status).toBe(200);

  const messages = parseMessages(
    await response.text(),
    response.headers.get("content-type") ?? "",
  );
  const message = messages.find(
    (candidate) =>
      candidate &&
      typeof candidate === "object" &&
      ("result" in candidate || "error" in candidate),
  );

  expect(message).toBeDefined();
  return message as JsonRpcMessage;
}

async function callTool(
  id: number,
  name: string,
  args: Record<string, unknown>,
): Promise<{ id: JsonRpcMessage["id"]; result: ToolResult }> {
  const message = await callRpc(id, "tools/call", {
    name,
    arguments: args,
  });

  expect(message.error).toBeUndefined();
  expect(message.result).toBeDefined();
  return { id: message.id, result: message.result as ToolResult };
}

function noteFrom(result: ToolResult): Record<string, unknown> {
  const structured = result.structuredContent as Record<string, unknown>;
  expect(structured).toBeDefined();
  return structured.note as Record<string, unknown>;
}

beforeEach(async () => {
  await reset();
});

describe("tool metadata", () => {
  it("advertises four tools with safety annotations and output schemas", async () => {
    const message = await callRpc(1, "tools/list", {});
    const tools = message.result?.tools ?? [];
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_notes",
    ]);

    expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
    expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
    expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);

    for (const name of ["list_notes", "get_note", "create_note", "delete_note"]) {
      expect(byName.get(name)?.outputSchema).toBeDefined();
    }
  });
});

describe("Zod input schemas", () => {
  it("applies the default limit and rejects out-of-range limits", () => {
    const parsed = listNotesInput.safeParse({});
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(parsed.data.limit).toBe(20);

    expect(listNotesInput.safeParse({ limit: 0 }).success).toBe(false);
    expect(listNotesInput.safeParse({ limit: 51 }).success).toBe(false);
    expect(listNotesInput.safeParse({ limit: 2.5 }).success).toBe(false);
  });

  it("rejects unknown fields", () => {
    expect(
      listNotesInput.safeParse({ account: "Karachi Foods", nonsense: true })
        .success,
    ).toBe(false);
    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "Called Ali",
        type: "call",
        extra: "x",
      }).success,
    ).toBe(false);
  });

  it("requires account and text and enforces string limits", () => {
    expect(createNoteInput.safeParse({ text: "x", type: "call" }).success).toBe(
      false,
    );
    expect(
      createNoteInput.safeParse({ account: "Karachi Foods", type: "call" })
        .success,
    ).toBe(false);
    expect(
      createNoteInput.safeParse({
        account: "a".repeat(81),
        text: "x",
        type: "call",
      }).success,
    ).toBe(false);
    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "a".repeat(1001),
        type: "call",
      }).success,
    ).toBe(false);
  });

  it("only accepts the closed type enum", () => {
    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "x",
        type: "email",
      }).success,
    ).toBe(false);
  });

  it("requires ISO dates and a follow-up date for follow-up notes", () => {
    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "x",
        type: "follow-up",
        followUpDate: "Friday",
      }).success,
    ).toBe(false);

    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "x",
        type: "follow-up",
      }).success,
    ).toBe(false);

    expect(
      createNoteInput.safeParse({
        account: "Karachi Foods",
        text: "x",
        type: "follow-up",
        followUpDate: "2026-12-04",
      }).success,
    ).toBe(true);
  });

  it("requires UUID note IDs for get_note and delete_note", () => {
    expect(getNoteInput.safeParse({ noteId: "not-a-uuid" }).success).toBe(false);
    expect(deleteNoteInput.safeParse({ noteId: "123" }).success).toBe(false);
    expect(
      getNoteInput.safeParse({
        noteId: "3f2b8c1e-5d4a-4c2b-9e10-7a6f5d4c3b2a",
      }).success,
    ).toBe(true);
  });

  it("reports recoverable tool errors for invalid input", async () => {
    const { result } = await callTool(2, "create_note", { account: "Karachi Foods" });
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain("Input validation error");
  });
});

describe("KV-backed notes lifecycle", () => {
  it("creates, gets, lists, and deletes a note", async () => {
    const created = await callTool(1, "create_note", {
      account: "Karachi Foods",
      text: "Called Ali; wants a price list on Friday.",
      type: "call",
    });
    expect(created.result.isError).toBeUndefined();
    const note = noteFrom(created.result);
    const noteId = note.noteId as string;
    expect(noteId).toMatch(/^[0-9a-f-]{36}$/);
    expect(note.account).toBe("Karachi Foods");
    expect(note.text).toBe("Called Ali; wants a price list on Friday.");

    const fetched = await callTool(2, "get_note", { noteId });
    expect(noteFrom(fetched.result).noteId).toBe(noteId);

    const listed = await callTool(3, "list_notes", {
      account: "Karachi Foods",
    });
    const listStructured = listed.result.structuredContent as {
      count: number;
      notes: Array<Record<string, unknown>>;
    };
    expect(listStructured.count).toBe(1);
    expect(listStructured.notes[0]?.noteId).toBe(noteId);
    expect(listed.result.content?.[0]?.text).toContain("Found 1 note");

    const deleted = await callTool(4, "delete_note", { noteId });
    const deletedStructured = deleted.result.structuredContent as {
      deleted: Record<string, unknown>;
    };
    expect(deletedStructured.deleted.noteId).toBe(noteId);
    expect(deletedStructured.deleted.text).toBe(
      "Called Ali; wants a price list on Friday.",
    );

    const missing = await callTool(5, "get_note", { noteId });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content?.[0]?.text).toContain("Call list_notes");
  });

  it("filters list_notes by keyword and returns newest first", async () => {
    await callTool(1, "create_note", {
      account: "Karachi Foods",
      text: "Wants a price list on Friday.",
      type: "call",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await callTool(2, "create_note", {
      account: "Karachi Foods",
      text: "Asked about delivery times.",
      type: "meeting",
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await callTool(3, "create_note", {
      account: "Lahore Traders",
      text: "Price negotiation next week.",
      type: "meeting",
    });

    const price = await callTool(4, "list_notes", { keyword: "price" });
    const priceStructured = price.result.structuredContent as {
      count: number;
      notes: Array<Record<string, unknown>>;
    };
    expect(priceStructured.count).toBe(2);

    const account = await callTool(5, "list_notes", {
      account: "Karachi Foods",
    });
    const accountStructured = account.result.structuredContent as {
      notes: Array<Record<string, unknown>>;
    };
    expect(accountStructured.notes.map((n) => n.text)).toEqual([
      "Asked about delivery times.",
      "Wants a price list on Friday.",
    ]);
  });

  it("keeps follow-up dates and returns a recoverable error when deleting an unknown note", async () => {
    const created = await callTool(1, "create_note", {
      account: "Karachi Foods",
      text: "Follow up on the price list.",
      type: "follow-up",
      followUpDate: "2026-12-04",
    });
    expect(noteFrom(created.result).followUpDate).toBe("2026-12-04");

    const missing = await callTool(2, "delete_note", {
      noteId: "3f2b8c1e-5d4a-4c2b-9e10-7a6f5d4c3b2a",
    });
    expect(missing.result.isError).toBe(true);
    expect(missing.result.content?.[0]?.text).toContain("nothing was deleted");
  });
});

describe("stateless concurrency", () => {
  it("handles 20 concurrent create_note calls without mixing inputs", async () => {
    const inputs = Array.from({ length: 20 }, (_, index) => ({
      account: `Concurrent Account ${index + 1}`,
      text: `Note number ${index + 1} for account ${index + 1}.`,
      type: "call" as const,
    }));

    const responses = await Promise.all(
      inputs.map((input, index) => callTool(index + 1, "create_note", input)),
    );

    const ids = new Set<string>();
    responses.forEach((response, index) => {
      expect(response.id).toBe(index + 1);
      const note = noteFrom(response.result);
      expect(note.account).toBe(inputs[index].account);
      expect(note.text).toBe(inputs[index].text);
      ids.add(note.noteId as string);
    });
    expect(ids.size).toBe(20);

    const reads = await Promise.all(
      [...ids].map((noteId, index) => callTool(100 + index, "get_note", { noteId })),
    );
    reads.forEach((response) => {
      expect(response.result.isError).toBeUndefined();
      expect(response.result.structuredContent).toBeDefined();
    });
  });
});

describe("resources", () => {
  it("advertises the note://{id} resource template", async () => {
    const message = await callRpc(1, "resources/templates/list", {});
    const templates = message.result?.resourceTemplates ?? [];
    expect(templates.map((template) => template.uriTemplate)).toContain(
      "note://{id}",
    );
  });

  it("lists a created note as a resource and reads its text back", async () => {
    const created = await callTool(1, "create_note", {
      account: "Karachi Foods",
      text: "Called Ali; wants a price list on Friday.",
      type: "call",
    });
    const noteId = noteFrom(created.result).noteId as string;

    const listed = await callRpc(2, "resources/list", {});
    const resources = listed.result?.resources ?? [];
    const resource = resources.find(
      (candidate) => candidate.uri === `note://${noteId}`,
    );
    expect(resource).toBeDefined();
    expect(resource?.name).toBe(noteId);
    expect(resource?.title).toContain("Karachi Foods");
    expect(resource?.mimeType).toBe("text/plain");

    const read = await callRpc(3, "resources/read", {
      uri: `note://${noteId}`,
    });
    const direct = read.result as unknown as {
      contents?: Array<{ uri?: string; mimeType?: string; text?: string }>;
    };
    expect(direct.contents).toHaveLength(1);
    expect(direct.contents?.[0]?.uri).toBe(`note://${noteId}`);
    expect(direct.contents?.[0]?.mimeType).toBe("text/plain");
    expect(direct.contents?.[0]?.text).toBe(
      "Called Ali; wants a price list on Friday.",
    );
  });

  it("answers -32602 when reading a note resource that does not exist", async () => {
    const response = await SELF.fetch(ENDPOINT, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "resources/read",
        params: { uri: "note://3f2b8c1e-5d4a-4c2b-9e10-7a6f5d4c3b2a" },
      }),
    });

    const messages = parseMessages(
      await response.text(),
      response.headers.get("content-type") ?? "",
    );
    const error = messages.find((candidate) => candidate.error !== undefined);
    expect(error?.error?.code).toBe(-32602);
  });
});

describe("summarize_notes prompt", () => {
  it("advertises the prompt with an optional tag argument", async () => {
    const message = await callRpc(1, "prompts/list", {});
    const prompts = message.result?.prompts ?? [];
    const prompt = prompts.find((candidate) => candidate.name === "summarize_notes");
    expect(prompt).toBeDefined();
    expect(prompt?.description).toBeTruthy();

    const tag = prompt?.arguments?.find((argument) => argument.name === "tag");
    expect(tag).toBeDefined();
    expect(tag?.required).toBe(false);
  });

  it("returns messages that direct the model to the notes tools and resources", async () => {
    const message = await callRpc(2, "prompts/get", {
      name: "summarize_notes",
      arguments: { tag: "price list" },
    });

    const messages = message.result?.messages ?? [];
    expect(messages).toHaveLength(1);
    expect(messages[0]?.role).toBe("user");

    const text = messages[0]?.content.text ?? "";
    expect(text).toContain('tagged "price list"');
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://{noteId}");
    expect(text).toContain("resources/read");
  });

  it("omits the tag clause when no argument is supplied", async () => {
    const message = await callRpc(3, "prompts/get", {
      name: "summarize_notes",
    });

    const text = message.result?.messages?.[0]?.content.text ?? "";
    expect(text).not.toContain('tagged "');
    expect(text).toContain("list_notes");
    expect(text).toContain("note://{noteId}");
  });
});

/**
 * Reads one `event: message` SSE frame (data line) from a stream, skipping
 * keepalive comment frames. The buffer lives on the reader so bytes that
 * arrive together are not lost between frames.
 */
class SseFrameReader {
  private buffer = "";

  constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {}

  async next(): Promise<JsonRpcMessage> {
    const decoder = new TextDecoder();
    for (;;) {
      const separator = this.buffer.indexOf("\n\n");
      if (separator !== -1) {
        const frame = this.buffer.slice(0, separator);
        this.buffer = this.buffer.slice(separator + 2);
        const dataLine = frame
          .split(/\r?\n/)
          .find((line) => line.startsWith("data:"));
        if (dataLine !== undefined) {
          return JSON.parse(dataLine.slice(5).replace(/^ /, "")) as JsonRpcMessage;
        }
        continue;
      }

      const { done, value } = await this.reader.read();
      if (done) {
        throw new Error("SSE stream closed before the expected frame arrived");
      }
      this.buffer += decoder.decode(value, { stream: true });
    }
  }
}

describe("connector-friendly requests", () => {
  const initializeBody = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "connector-probe", version: "1.0" },
    },
  });

  it("accepts initialize POSTed to the bare worker root (no /mcp path)", async () => {
    const response = await SELF.fetch("https://example.com/", {
      method: "POST",
      headers: HEADERS,
      body: initializeBody,
    });

    expect(response.status).toBe(200);
    const messages = parseMessages(
      await response.text(),
      response.headers.get("content-type") ?? "",
    );
    const result = messages.find((candidate) => candidate.result !== undefined);
    expect(result?.result).toBeDefined();
  });

  it("normalizes an Accept header that lacks text/event-stream", async () => {
    const response = await SELF.fetch(ENDPOINT, {
      method: "POST",
      headers: { ...HEADERS, Accept: "application/json" },
      body: initializeBody,
    });

    expect(response.status).toBe(200);
    const messages = parseMessages(
      await response.text(),
      response.headers.get("content-type") ?? "",
    );
    const result = messages.find((candidate) => candidate.result !== undefined);
    expect(result?.result).toBeDefined();
  });

  it("still 404s unknown paths", async () => {
    const response = await SELF.fetch("https://example.com/other", {
      method: "POST",
      headers: HEADERS,
      body: initializeBody,
    });
    expect(response.status).toBe(404);
  });
});

describe("list-changed notifications", () => {
  it("delivers resources/list_changed to an open subscriptions/listen stream when a note is created", async () => {
    // Both exchanges run through the Worker's shared handler directly instead
    // of `SELF.fetch`: vitest-pool-workers gives every fetch its own workerd
    // I/O context, and a stream opened by one request cannot be written to
    // from another in that harness. Real `wrangler dev` serves both requests
    // from one isolate and delivers the notification — the two-curl demo
    // verifies that path end to end.
    const handler = getHandler(env);
    const ctx = {
      waitUntil: () => {},
      passThroughOnException: () => {},
    } as unknown as ExecutionContext;

    const listenResponse = await handler(
      new Request(ENDPOINT, {
        method: "POST",
        headers: {
          ...MODERN_HEADERS,
          // SEP-2243: modern requests must carry `Mcp-Method` (and `Mcp-Name`
          // for name-bearing methods) mirroring the body.
          "Mcp-Method": "subscriptions/listen",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 900,
          method: "subscriptions/listen",
          params: {
            _meta: ENVELOPE,
            notifications: { resourcesListChanged: true },
          },
        }),
      }),
      env,
      ctx,
    );

    expect(listenResponse.status).toBe(200);
    expect(listenResponse.headers.get("content-type")).toContain(
      "text/event-stream",
    );

    const reader = listenResponse.body!.getReader();
    const frames = new SseFrameReader(reader);
    try {
      const ack = await frames.next();
      expect(ack.method).toBe("notifications/subscriptions/acknowledged");
      expect(
        (ack.params as { notifications: Record<string, unknown> }).notifications
          .resourcesListChanged,
      ).toBe(true);

      const createResponse = await handler(
        new Request(ENDPOINT, {
          method: "POST",
          headers: HEADERS,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 901,
            method: "tools/call",
            params: {
              name: "create_note",
              arguments: {
                account: "Karachi Foods",
                text: "Notified about this note.",
                type: "call",
              },
            },
          }),
        }),
        env,
        ctx,
      );
      const createMessage = parseMessages(
        await createResponse.text(),
        createResponse.headers.get("content-type") ?? "",
      ).find((candidate) => candidate.result !== undefined);
      expect(createMessage?.error).toBeUndefined();

      const notification = await frames.next();
      expect(notification.method).toBe("notifications/resources/list_changed");
      const notificationParams = notification.params as {
        _meta?: Record<string, unknown>;
      };
      expect(
        notificationParams._meta?.["io.modelcontextprotocol/subscriptionId"],
      ).toBe(900);
    } finally {
      await reader.cancel();
    }
  }, 15000);
});
