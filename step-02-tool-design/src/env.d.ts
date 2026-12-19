// Bindings for the Mr. Stockroom notes MCP server.
declare namespace Cloudflare {
  interface Env {
    /** Workers KV namespace that stores account notes. */
    NOTES: KVNamespace;
    /** Set to "true" to expose the deliberately bad `manage_notes` tool for comparison. */
    ENABLE_BAD_TOOL?: string;
  }
}

interface Env extends Cloudflare.Env {}
