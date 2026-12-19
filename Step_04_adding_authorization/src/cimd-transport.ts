import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import type { CimdOptions } from "@better-auth/cimd";

/**
 * The transport `cimd()` uses to fetch Client ID Metadata Documents.
 *
 * Better Auth does not ship one for Workers: the bundled `@better-auth/cimd/node`
 * fetcher relies on `node:dns` to resolve once and pin the connection, which
 * does not exist here. On Workers the platform fetch *is* the network boundary —
 * outbound requests resolve through Cloudflare's resolvers, not the caller's —
 * so DNS rebinding and private-range fallback are not reachable the way they are
 * on an operator-managed Node host. What this transport enforces on top of it:
 *
 * - HTTPS only (CIMD client IDs are HTTPS URLs; no plaintext downgrade).
 * - GET/HEAD only, so a document fetch cannot smuggle a write.
 * - A syntactic public-routability check on the hostname (`isPublicRoutableHost`),
 *   the single source of truth in Better Auth for RFC 6890 / RFC 6761 — it
 *   rejects `localhost`, private, link-local (incl. `169.254.169.254`), and
 *   cloud-metadata hosts by name before any request is sent.
 * - `redirect: "manual"`: redirects are returned to the caller, never followed,
 *   so a document cannot bounce us at an internal address.
 */
type FetchClientMetadataResource = NonNullable<
  CimdOptions["fetchClientMetadataResource"]
>;

export const fetchClientMetadataResource: FetchClientMetadataResource = async (
  input,
  init,
) => {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (url.protocol !== "https:") {
    throw new TypeError("CIMD Workers transport requires an HTTPS URL");
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    throw new TypeError("CIMD Workers transport supports only GET and HEAD");
  }
  if (!isPublicRoutableHost(url.hostname)) {
    throw new TypeError(
      "metadata hostname must be a public-routable host",
    );
  }

  return fetch(url, {
    method: request.method,
    headers: request.headers,
    redirect: "manual",
    signal: request.signal,
  });
};
