// The plugin's own sign-in for capture (docs/auto-capture-design.md, section 2).
//
// A public OAuth client of the MCP host's server (docs/authentication.md, MCP clients), signed
// in with the authorization code flow, PKCE (S256) and a loopback redirect (RFC 8252):
//
// 1. Read the server's metadata at `/.well-known/oauth-authorization-server/auth`.
// 2. Listen on 127.0.0.1, on a port the system picks, at `/callback`.
// 3. Register a public client for that redirect (RFC 7591). The server has no Client ID
//    Metadata Document for the plugin yet, so each sign-in registers its own.
// 4. Open the browser at the authorize endpoint, asking for `capture offline_access` and
//    nothing else: capture to send turns, offline_access for a refresh token. The person's
//    space is named by the person the token acts for, so no other scope is needed.
// 5. Take the one callback whose state matches, check `iss`, and swap the code for tokens.
//
// It runs only when the person asks (`/metaphor:capture on`, slice 6). Endpoints that receive a
// token must be on the MCP host itself; the browser may go to the console's host.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { CaptureError, type Fetch, fieldOf, form, request, safeUrl } from "./http.ts";
import { type Callback, listenLoopback, type Opener, openBrowser } from "./loopback.ts";
import type { Grant } from "./token-store.ts";

/** Where production's MCP host serves, as apps/mcp/wrangler.jsonc sets MCP_ORIGIN. */
export const PRODUCTION_ORIGIN = "https://mcp.metaphorlabs.io";

/** The scopes the plugin asks for, and the one it must get. */
export const CAPTURE_SCOPE = "capture";
export const REQUESTED_SCOPE = `${CAPTURE_SCOPE} offline_access`;

/** Where the OAuth server's metadata is, under the MCP host (RFC 8414, issuer `<origin>/auth`). */
const METADATA_PATH = "/.well-known/oauth-authorization-server/auth";
/** The resource every token is issued for (packages/auth MCP_PATH). */
const RESOURCE_PATH = "/mcp";

/** How long the person has to say yes in the browser. */
export const SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

/** An access token's life when the server doesn't say. The server's is an hour. */
const DEFAULT_ACCESS_LIFETIME_S = 3600;
/** The longest access token life taken from an answer. A longer one is cut to this. */
export const MAX_ACCESS_LIFETIME_S = 24 * 60 * 60;

/** Callback fields that must appear at most once. */
const CALLBACK_SINGLES = ["state", "iss", "code", "error"];

export interface ServerMetadata {
  readonly issuer: string;
  readonly authorizationEndpoint: URL;
  readonly tokenEndpoint: URL;
  readonly registrationEndpoint: URL;
  readonly revocationEndpoint: URL | undefined;
  readonly issParameter: boolean;
}

/** A PKCE verifier and its S256 challenge (RFC 7636). */
export function pkcePair(): { verifier: string; challenge: string } {
  // 32 random bytes: 43 characters of base64url, the shortest verifier RFC 7636 allows.
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

/** A fresh, single-use state. */
export function newState(): string {
  return randomBytes(32).toString("base64url");
}

/** Whether two secrets are equal, in time that doesn't depend on where they differ. */
export function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.byteLength === right.byteLength && timingSafeEqual(left, right);
}

/** `origin` as the MCP host's origin: https, or http to this machine, and nothing past it. */
export function originOf(text: string): URL {
  const url = safeUrl(text);
  if (url === undefined || url.pathname !== "/" || url.search !== "") {
    throw new CaptureError("bad-origin");
  }
  return url;
}

/** Reads the server's metadata, holding each endpoint that gets a token to the MCP host. */
export async function discover(fetchFn: Fetch, origin: URL): Promise<ServerMetadata> {
  const answer = await request(fetchFn, new URL(METADATA_PATH, origin), { method: "GET" });
  if (answer.status !== 200) throw new CaptureError("metadata-unavailable");
  const read = (name: string) => fieldOf(answer.json, name);
  const sameHost = (name: string) => {
    const url = safeUrl(read(name));
    return url !== undefined && url.origin === origin.origin ? url : undefined;
  };
  const issuer = read("issuer");
  const authorizationEndpoint = safeUrl(read("authorization_endpoint"));
  const tokenEndpoint = sameHost("token_endpoint");
  const registrationEndpoint = sameHost("registration_endpoint");
  const revocation = read("revocation_endpoint");
  const revocationEndpoint = revocation === undefined ? undefined : sameHost("revocation_endpoint");
  const methods = read("code_challenge_methods_supported");
  if (
    typeof issuer !== "string" ||
    issuer !== `${origin.origin}/auth` ||
    authorizationEndpoint === undefined ||
    tokenEndpoint === undefined ||
    registrationEndpoint === undefined ||
    (revocation !== undefined && revocationEndpoint === undefined) ||
    !(Array.isArray(methods) && methods.includes("S256"))
  ) {
    throw new CaptureError("metadata-invalid");
  }
  return {
    issuer,
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    revocationEndpoint,
    issParameter: read("authorization_response_iss_parameter_supported") === true,
  };
}

/** Registers a public client for `redirectUri` and returns its client ID. */
export async function register(
  fetchFn: Fetch,
  metadata: ServerMetadata,
  redirectUri: string,
): Promise<string> {
  const answer = await request(fetchFn, metadata.registrationEndpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Metaphor capture for Claude Code",
      application_type: "native",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      scope: REQUESTED_SCOPE,
    }),
  });
  const clientId = fieldOf(answer.json, "client_id");
  if (answer.status !== 201 && answer.status !== 200) throw new CaptureError("register-refused");
  if (typeof clientId !== "string" || clientId.length === 0 || clientId.length > 512) {
    throw new CaptureError("register-invalid");
  }
  return clientId;
}

/** The authorize URL the browser opens. */
export function authorizeUrl(
  metadata: ServerMetadata,
  fields: {
    clientId: string;
    redirectUri: string;
    state: string;
    challenge: string;
    resource: string;
  },
): URL {
  const url = new URL(metadata.authorizationEndpoint);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: fields.clientId,
    redirect_uri: fields.redirectUri,
    scope: REQUESTED_SCOPE,
    state: fields.state,
    code_challenge: fields.challenge,
    code_challenge_method: "S256",
    resource: fields.resource,
  }).toString();
  return url;
}

/**
 * The code in a callback, once its state is the one sent and its `iss` the server's. Throws on
 * an error the server sent back. Returns undefined for a callback that is not the answer, which
 * the listener refuses and keeps waiting past.
 */
export function codeOf(
  query: URLSearchParams,
  expected: { state: string; issuer: string; issRequired: boolean },
): string | undefined {
  // A repeated field could mean one thing here and another to whoever reads it next.
  if (CALLBACK_SINGLES.some((name) => query.getAll(name).length > 1)) return undefined;
  const state = query.get("state");
  if (state === null || !sameSecret(state, expected.state)) return undefined;
  const iss = query.get("iss");
  if (iss !== null ? iss !== expected.issuer : expected.issRequired) {
    throw new CaptureError("issuer-mismatch");
  }
  if (query.get("error") !== null) throw new CaptureError("consent-refused");
  const code = query.get("code");
  if (code === null || code.length === 0 || code.length > 2048) {
    throw new CaptureError("no-code");
  }
  return code;
}

interface Tokens {
  readonly accessToken: string;
  readonly refreshToken: string | undefined;
  readonly expiresInS: number;
  readonly scope: string | undefined;
}

function tokensOf(json: unknown): Tokens | undefined {
  const access = fieldOf(json, "access_token");
  const refresh = fieldOf(json, "refresh_token");
  const type = fieldOf(json, "token_type");
  const expires = fieldOf(json, "expires_in");
  const scope = fieldOf(json, "scope");
  if (typeof access !== "string" || access.length === 0) return undefined;
  if (typeof type !== "string" || type.toLowerCase() !== "bearer") return undefined;
  if (refresh !== undefined && (typeof refresh !== "string" || refresh.length === 0)) {
    return undefined;
  }
  // Absent means the scope asked for (RFC 6749, 5.1). Present, it is a string or the answer is.
  const granted = scope === undefined ? undefined : typeof scope === "string" ? scope : null;
  if (granted === null) return undefined;
  // Absent means the server's default. Present, a whole number of seconds, or nothing is used.
  const lifetime =
    expires === undefined
      ? DEFAULT_ACCESS_LIFETIME_S
      : typeof expires === "number" && Number.isSafeInteger(expires) && expires > 0
        ? expires
        : undefined;
  if (lifetime === undefined) return undefined;
  return {
    accessToken: access,
    refreshToken: refresh,
    expiresInS: Math.min(lifetime, MAX_ACCESS_LIFETIME_S),
    scope: granted,
  };
}

/** Swaps the code for tokens and returns the grant to keep. */
export async function exchange(
  fetchFn: Fetch,
  origin: URL,
  metadata: ServerMetadata,
  fields: { clientId: string; code: string; verifier: string; redirectUri: string; now: number },
): Promise<Grant> {
  const resource = new URL(RESOURCE_PATH, origin).href;
  const answer = await request(fetchFn, metadata.tokenEndpoint, {
    method: "POST",
    ...form({
      grant_type: "authorization_code",
      code: fields.code,
      code_verifier: fields.verifier,
      redirect_uri: fields.redirectUri,
      client_id: fields.clientId,
      resource,
    }),
  });
  if (answer.status !== 200) throw new CaptureError("exchange-refused");
  const tokens = tokensOf(answer.json);
  if (tokens === undefined || tokens.refreshToken === undefined) {
    throw new CaptureError("exchange-invalid");
  }
  // The person may have narrowed the yes on the consent page.
  if (tokens.scope !== undefined && !tokens.scope.split(" ").includes(CAPTURE_SCOPE)) {
    throw new CaptureError("capture-not-granted");
  }
  return {
    origin: origin.origin,
    clientId: fields.clientId,
    tokenEndpoint: metadata.tokenEndpoint.href,
    revocationEndpoint: metadata.revocationEndpoint?.href,
    refreshToken: tokens.refreshToken,
    accessToken: tokens.accessToken,
    accessExpiresAt: fields.now + tokens.expiresInS * 1000,
    grantedAt: fields.now,
  };
}

export type RefreshResult =
  | { readonly kind: "refreshed"; readonly grant: Grant }
  /** The refresh token is no good: revoked, expired or used. The person must sign in again. */
  | { readonly kind: "signed-out" }
  /** The server couldn't be reached or failed. Try again later. */
  | { readonly kind: "retry" };

/**
 * Swaps the refresh token for new tokens. The server rotates refresh tokens, so the new one
 * replaces the old, which no longer works: the caller must keep the result before using it.
 */
export async function refresh(fetchFn: Fetch, grant: Grant, now: number): Promise<RefreshResult> {
  const endpoint = safeUrl(grant.tokenEndpoint);
  if (endpoint === undefined || endpoint.origin !== grant.origin) return { kind: "signed-out" };
  let answer: Awaited<ReturnType<typeof request>>;
  try {
    answer = await request(fetchFn, endpoint, {
      method: "POST",
      ...form({
        grant_type: "refresh_token",
        refresh_token: grant.refreshToken,
        client_id: grant.clientId,
        resource: new URL(RESOURCE_PATH, grant.origin).href,
      }),
    });
  } catch {
    return { kind: "retry" };
  }
  if (answer.status === 429 || answer.status >= 500) return { kind: "retry" };
  if (answer.status !== 200) return { kind: "signed-out" };
  const tokens = tokensOf(answer.json);
  if (tokens === undefined) return { kind: "retry" };
  if (tokens.scope !== undefined && !tokens.scope.split(" ").includes(CAPTURE_SCOPE)) {
    return { kind: "signed-out" };
  }
  return {
    kind: "refreshed",
    grant: {
      ...grant,
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken ?? grant.refreshToken,
      accessExpiresAt: now + tokens.expiresInS * 1000,
    },
  };
}

/** Revokes the grant's refresh token, and so its access tokens (RFC 7009). Best effort. */
export async function revoke(fetchFn: Fetch, grant: Grant): Promise<boolean> {
  const endpoint =
    grant.revocationEndpoint === undefined ? undefined : safeUrl(grant.revocationEndpoint);
  if (endpoint === undefined || endpoint.origin !== grant.origin) return false;
  try {
    const answer = await request(fetchFn, endpoint, {
      method: "POST",
      ...form({
        token: grant.refreshToken,
        token_type_hint: "refresh_token",
        client_id: grant.clientId,
      }),
    });
    return answer.status === 200;
  } catch {
    return false;
  }
}

export interface SignInOptions {
  /** The MCP host. Production's unless named. */
  readonly origin?: string;
  readonly fetch?: Fetch;
  readonly open?: Opener;
  /** Called with the address to open, so the person can open it by hand if the browser didn't. */
  readonly onUrl?: (url: string) => void;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  /** Stands in for the listener in tests. */
  readonly listen?: typeof listenLoopback;
}

/**
 * Signs the person in for capture through their browser and returns the grant. Throws a
 * CaptureError when they say no, the time runs out or the server refuses.
 */
export async function signIn(options: SignInOptions = {}): Promise<Grant> {
  const fetchFn = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const origin = originOf(options.origin ?? PRODUCTION_ORIGIN);
  const metadata = await discover(fetchFn, origin);
  const state = newState();
  const { verifier, challenge } = pkcePair();
  const listener = await (options.listen ?? listenLoopback)({
    timeoutMs: options.timeoutMs ?? SIGN_IN_TIMEOUT_MS,
    accept: (callback: Callback) =>
      codeOf(callback.query, {
        state,
        issuer: metadata.issuer,
        issRequired: metadata.issParameter,
      }),
  });
  try {
    const clientId = await register(fetchFn, metadata, listener.redirectUri);
    const url = authorizeUrl(metadata, {
      clientId,
      redirectUri: listener.redirectUri,
      state,
      challenge,
      resource: new URL(RESOURCE_PATH, origin).href,
    });
    options.onUrl?.(url.href);
    await (options.open ?? openBrowser)(url);
    const code = await listener.code;
    return await exchange(fetchFn, origin, metadata, {
      clientId,
      code,
      verifier,
      redirectUri: listener.redirectUri,
      now: now(),
    });
  } finally {
    listener.close();
  }
}
