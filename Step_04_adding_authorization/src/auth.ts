import { cimd } from "@better-auth/cimd";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { mcp } from "@better-auth/mcp";
import { fetchClientMetadataResource } from "./cimd-transport";

/**
 * Public origin clients use to reach this Worker. MCP's `resource` identifier
 * and the OAuth issuer are derived from it, so it must be the real origin in
 * production (https://<worker>.workers.dev) and the loopback origin in dev.
 */
export function mcpOrigin(env?: Partial<Env>): string {
  return env?.BETTER_AUTH_URL ?? "http://localhost:8787";
}

/**
 * The protected-resource identifier (RFC 8707/9728): the URL MCP clients
 * connect to. Access tokens are issued with this as their `aud`, and it is
 * published in the RFC 9728 protected-resource metadata. `requireMcpAuth`
 * must be given the same value.
 */
export function mcpResource(env?: Partial<Env>): string {
  return new URL("/mcp", mcpOrigin(env)).href;
}

/**
 * The user's first company, used as a token-claim fallback when no consent
 * reference was recorded (every user gets a personal company on sign-up).
 */
async function firstOrganizationId(
  db: D1Database | undefined,
  userId: string,
): Promise<string | undefined> {
  if (!db) return undefined;
  const row = await db
    .prepare(
      `SELECT "organizationId" FROM "member"
       WHERE "userId" = ?
       ORDER BY "createdAt"
       LIMIT 1`,
    )
    .bind(userId)
    .first<{ organizationId: string }>();
  return row?.organizationId;
}

/**
 * Better Auth factory for this Worker.
 *
 * `env` is optional (and partial) so the same file can be loaded by the
 * Better Auth CLI (`npx auth generate` runs in plain Node with no Worker
 * bindings — the root `auth.ts` passes only a database to introspect).
 * At runtime `getAuth(env)` builds the real instance against the D1 binding.
 */
export function createAuth(env?: Partial<Env>) {
  const origin = mcpOrigin(env);
  const resource = mcpResource(env);

  const auth = betterAuth({
    // Signs session cookies, OAuth codes, and the JWT plugin's tokens. Must be
    // stable across requests, or every cookie/token minted before a restart
    // becomes invalid.
    secret: env?.BETTER_AUTH_SECRET,

    // Authorization-server base URL. Better Auth appends its base path, so the
    // OAuth issuer becomes `${origin}/api/auth` and routes live under it.
    // This also feeds `resource` consistency checks and redirect URLs.
    baseURL: origin,

    // Better Auth's native D1 support: passing the binding is enough, the
    // adapter is detected from the D1 surface (batch() for atomic writes —
    // D1 has no interactive transactions).
    database: env?.DB,

    // Individual-credential sign-in: users create an account with email +
    // password and sign in with those credentials. The OAuth flow redirects
    // unauthenticated users to /sign-in, which posts to these endpoints.
    emailAndPassword: {
      enabled: true,
    },

    // Keep the JWT plugin's session-token minting route (`/api/auth/token`)
    // off: with MCP the only tokens that matter are OAuth access tokens, and
    // a session JWT shares the access token's signing key — a resource server
    // checking only issuer+audience must not be able to mint one.
    disabledPaths: ["/token"],

    advanced: {
      // Record the real client IP from Cloudflare's edge header instead of
      // x-forwarded-for (client-spoofable when the client can set headers).
      ipAddress: {
        ipAddressHeaders: ["cf-connecting-ip"],
      },
    },

    plugins: [
      // Signs access/ID tokens and serves `/jwks`, which `requireMcpAuth`
      // and external resource servers use to verify tokens. The header it
      // would set on session responses is disabled for the same reason as
      // `disabledPaths` above: session JWTs must not look like access tokens.
      jwt({ disableSettingJwtHeader: true }),

      // The OAuth 2.1 authorization server *for* MCP (it wraps oauthProvider —
      // never register `oauthProvider()` alongside it):
      // - serves `/oauth2/authorize`, `/oauth2/token`, `/oauth2/userinfo`,
      // - binds issued tokens to `resource` (the /mcp URL),
      // - serves RFC 9728 protected-resource metadata at
      //   `/.well-known/oauth-protected-resource` (+ the /mcp-suffixed alias)
      //   and RFC 8414 authorization-server metadata for discovery.
      mcp({
        // Browser pages the provider redirects to when the flow needs a human.
        // Both receive the signed original authorize query in their URL and
        // hand the user back to /api/auth/oauth2/authorize (login) or
        // /api/auth/oauth2/consent (approval) — see src/auth-pages.ts.
        loginPage: "/sign-in",
        consentPage: "/consent",

        resource,

        // Dynamic Client Registration stays ON as the fallback the MCP
        // authorization spec still permits: an unauthenticated POST
        // /oauth2/register registers a client for senders that cannot host
        // a Client ID Metadata Document. CIMD (below) is the primary path.
        // `allowDynamicClientRegistration` enables the endpoint (and advertises
        // `registration_endpoint` in the AS metadata); the unauthenticated flag
        // only waives the login requirement once it is enabled.
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,

        // Stamp the company onto every access token. Resource requests then
        // resolve their scope from the *verified* token alone — tool arguments
        // can never name a different company. `org_id` is not a reserved JWT
        // claim, so the provider merges it into the signed token.
        customAccessTokenClaims: async ({ user, referenceId }) => {
          if (!user?.id) return {};
          const organizationId =
            referenceId ?? (await firstOrganizationId(env?.DB, user.id));
          return organizationId !== undefined ? { org_id: organizationId } : {};
        },

        // Tie consent (and therefore the token) to the session's active
        // company, so switching company in the organization plugin issues
        // tokens for the newly chosen company. There is no extra pre-consent
        // page: `shouldRedirect` always returns false and the page below is
        // never reached.
        postLogin: {
          page: "/consent",
          shouldRedirect: () => false,
          consentReferenceId: ({ session }) =>
            typeof session.activeOrganizationId === "string" &&
            session.activeOrganizationId.length > 0
              ? session.activeOrganizationId
              : undefined,
        },
      }),

      // Client ID Metadata Documents: a client identifies itself by an HTTPS
      // client_id URL and we fetch its metadata document through our own
      // transport (Workers has no node:dns, see cimd-transport.ts).
      // metadataProfile pins draft-00 rules the MCP 2026-07-28 profile
      // requires (client_name + redirect_uris mandatory).
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),

      // Organizations: every user belongs to a company with a role.
      // `creatorRole: "admin"` makes the member row for a company's creator
      // an "admin" (the built-in roles are owner/admin/member; we only ever
      // assign admin or member — owner is never used).
      organization({
        creatorRole: "admin",
        // Companies come from the personal company created on first sign-in
        // (below) or from invitations; users may not mint extra companies.
        allowUserToCreateOrganization: false,
      }),
    ],

    databaseHooks: {
      user: {
        create: {
          // Fires once, when a user record is first created — i.e. on the
          // first successful sign-in of a new user. Give them their personal
          // company in the same step so "every user belongs to a company"
          // holds from the moment the account exists. `userId` is the
          // server-only way to create on behalf of a user (no session exists
          // yet), per the organization plugin's API.
          after: async (user) => {
            // Employees who applied through /request-access already have a
            // pending request tied to an admin's company. Do not give them a
            // personal company: that would make them an admin and bypass the
            // approval gate.
            if (env?.DB) {
              const pending = await env.DB.prepare(
                `SELECT 1 AS ok FROM "accessRequest"
                 WHERE lower("email") = lower(?) AND "status" = 'pending'
                 LIMIT 1`,
              )
                .bind(user.email)
                .first<{ ok: number }>();
              if (pending !== null) return;
            }

            const owner =
              user.name?.trim() || user.email.split("@")[0] || "Personal";
            try {
              await auth.api.createOrganization({
                body: {
                  name: `${owner}'s company`,
                  // user.id is a UUID, so the slug is unique per user.
                  slug: `personal-${user.id}`,
                  userId: user.id,
                },
              });
            } catch (error) {
              // Don't fail the sign-in itself: surface the problem instead of
              // leaving a half-finished auth flow the user cannot retry.
              console.error("failed to create personal company:", error);
            }
          },
        },
      },
    },
  });

  return auth;
}

let instance: ReturnType<typeof createAuth> | undefined;

/** The Worker's single Better Auth instance, created on first use. */
export function getAuth(env: Env): ReturnType<typeof createAuth> {
  instance ??= createAuth(env);
  return instance;
}
