
https://learn-mcp-step-01.448631.workers.dev/mcp

What I learned: How to build a Cloudflare Worker that implements the MCP protocol with two tools (greet and get_time) using Zod for input validation and the agents SDK for MCP handling.

What was hard and how I got past it: Understanding the MCP event-stream response format and how to parse JSON messages from the text/event-stream content-type. I resolved this by examining the proof logs and the test code that shows how to split on newlines and parse data lines.

What I will learn next on my own: How to add more tools to the MCP server and how to test them locally using wrangler dev, including understanding the full MCP initialization handshake.