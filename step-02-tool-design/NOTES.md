

https://learn-mcp-step-02a.448631.workers.dev/mcp

What I learned: MCP tools need tight Zod schemas, outputSchema for structured parsing, and annotations (readOnlyHint, destructiveHint, idempotentHint) so models can make better choices and clients can handle results properly.

What was hard: Understanding the KV inverted-timestamp key scheme for newest-first listing, and getting the Cloudflare test environment (SELF, reset) working with the MCP RPC protocol.

How I got past it: Ran the vitest tests step by step, read the stateless.test.ts to see expected RPC messages, and traced how KV list/put/index keys work together.

What I will learn next on my own: How to add authentication and per-rep scoping to the KV namespace, and how KV eventual consistency affects note listing across regions.