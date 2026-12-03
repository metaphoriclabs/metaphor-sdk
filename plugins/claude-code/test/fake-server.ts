// A stand-in for the MCP host, on 127.0.0.1: the OAuth server's metadata, register, authorize,
// token and revoke, POST /capture and POST /capture/forget, shaped as apps/mcp, apps/api and
// packages/auth answer.
// It keeps each turn once by key, as the server does, so a test can count what it was sent.
// Every token it issues is made from parts and random bytes at run time.

import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { j } from "./fixtures.ts";

export interface Issued {
  readonly accessToken: string;
  readonly refreshToken: string;
}

interface PendingCode {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly challenge: string;
  readonly scope: string;
}

export interface FakeServer {
  readonly origin: string;
  /** Every turn kept, by key, with how many times it was written. */
  readonly kept: Map<string, { text: string; writes: number }>;
  /** Each request the server took, as `METHOD path`. */
  readonly requests: string[];
  /** Every token it issued. */
  readonly issued: Issued[];
  /** What /capture answers next, before anything else, while it has entries. */
  readonly captureScript: ((request: IncomingMessage) => Response | undefined)[];
  /** The keys of each forget the server took, one list a request. */
  readonly forgets: string[][];
  /** Keys kept but not yet written: a forget takes them back and names them `dropped`. */
  readonly waiting: Set<string>;
  /** What /capture/forget answers next, before anything else, while it has entries. */
  readonly forgetScript: ((request: IncomingMessage) => Response | undefined)[];
  /** The scope the consent page grants: what was asked unless set. */
  grantScope: string | undefined;
  /** Whether the refresh endpoint refuses every refresh token. */
  refuseRefresh: boolean;
  revoked: string[];
  readonly authorizeUrls: URL[];
  close(): Promise<void>;
}

const token = (kind: "at" | "rt") => j("mtph", "_", kind, "_", randomBytes(24).toString("hex"));

function send(response: ServerResponse, status: number, body: unknown, headers = {}): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    ...headers,
  });
  response.end(JSON.stringify(body));
}

async function read(request: IncomingMessage): Promise<string> {
  const parts: Buffer[] = [];
  for await (const part of request) parts.push(Buffer.from(part));
  return Buffer.concat(parts).toString("utf8");
}

export async function fakeServer(): Promise<FakeServer> {
  const clients = new Map<string, string[]>();
  const codes = new Map<string, PendingCode>();
  const access = new Set<string>();
  const refreshTokens = new Map<string, string>();
  let origin = "";

  const state: FakeServer = {
    origin: "",
    kept: new Map(),
    requests: [],
    issued: [],
    captureScript: [],
    forgets: [],
    waiting: new Set(),
    forgetScript: [],
    grantScope: undefined,
    refuseRefresh: false,
    revoked: [],
    authorizeUrls: [],
    close: async () => {},
  };

  function issue(clientId: string): Issued & { scope: string } {
    const pair = { accessToken: token("at"), refreshToken: token("rt") };
    access.add(pair.accessToken);
    refreshTokens.set(pair.refreshToken, clientId);
    state.issued.push(pair);
    return { ...pair, scope: "capture offline_access" };
  }

  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", origin);
    state.requests.push(`${request.method} ${url.pathname}`);
    const body = request.method === "POST" ? await read(request) : "";

    if (url.pathname === "/.well-known/oauth-authorization-server/auth") {
      return send(response, 200, {
        issuer: `${origin}/auth`,
        authorization_endpoint: `${origin}/auth/oauth2/authorize`,
        token_endpoint: `${origin}/auth/oauth2/token`,
        registration_endpoint: `${origin}/auth/oauth2/register`,
        revocation_endpoint: `${origin}/auth/oauth2/revoke`,
        scopes_supported: ["memory", "offline_access", "capture"],
        code_challenge_methods_supported: ["S256"],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (url.pathname === "/auth/oauth2/register") {
      const fields = JSON.parse(body);
      if (fields.token_endpoint_auth_method !== "none") {
        return send(response, 400, { error: "invalid_client_metadata" });
      }
      const clientId = randomBytes(12).toString("hex");
      clients.set(clientId, fields.redirect_uris);
      return send(response, 201, { client_id: clientId });
    }
    if (url.pathname === "/auth/oauth2/authorize") {
      state.authorizeUrls.push(url);
      const query = url.searchParams;
      const clientId = query.get("client_id") ?? "";
      const redirectUri = query.get("redirect_uri") ?? "";
      if (!clients.get(clientId)?.includes(redirectUri)) {
        return send(response, 400, { error: "invalid_redirect_uri" });
      }
      if (query.get("code_challenge_method") !== "S256" || !query.get("code_challenge")) {
        return send(response, 400, { error: "invalid_request" });
      }
      const code = randomBytes(16).toString("hex");
      codes.set(code, {
        clientId,
        redirectUri,
        challenge: query.get("code_challenge") ?? "",
        scope: state.grantScope ?? query.get("scope") ?? "",
      });
      const back = new URL(redirectUri);
      back.searchParams.set("code", code);
      back.searchParams.set("state", query.get("state") ?? "");
      back.searchParams.set("iss", `${origin}/auth`);
      response.writeHead(302, { location: back.href });
      return response.end();
    }
    if (url.pathname === "/auth/oauth2/token") {
      const fields = new URLSearchParams(body);
      if (fields.get("grant_type") === "authorization_code") {
        const pending = codes.get(fields.get("code") ?? "");
        codes.delete(fields.get("code") ?? "");
        const verifier = fields.get("code_verifier") ?? "";
        const challenge = createHash("sha256").update(verifier).digest("base64url");
        if (
          pending === undefined ||
          pending.clientId !== fields.get("client_id") ||
          pending.redirectUri !== fields.get("redirect_uri") ||
          pending.challenge !== challenge
        ) {
          return send(response, 400, { error: "invalid_grant" });
        }
        const made = issue(pending.clientId);
        return send(response, 200, {
          access_token: made.accessToken,
          refresh_token: made.refreshToken,
          token_type: "Bearer",
          expires_in: 3600,
          scope: pending.scope,
        });
      }
      if (fields.get("grant_type") === "refresh_token") {
        const old = fields.get("refresh_token") ?? "";
        const clientId = refreshTokens.get(old);
        if (state.refuseRefresh || clientId === undefined || clientId !== fields.get("client_id")) {
          return send(response, 400, { error: "invalid_grant" });
        }
        // Rotation: the old refresh token stops working.
        refreshTokens.delete(old);
        const made = issue(clientId);
        return send(response, 200, {
          access_token: made.accessToken,
          refresh_token: made.refreshToken,
          token_type: "Bearer",
          expires_in: 3600,
          scope: made.scope,
        });
      }
      return send(response, 400, { error: "unsupported_grant_type" });
    }
    if (url.pathname === "/auth/oauth2/revoke") {
      const revoked = new URLSearchParams(body).get("token") ?? "";
      state.revoked.push(revoked);
      refreshTokens.delete(revoked);
      response.writeHead(200);
      return response.end();
    }
    if (url.pathname === "/capture/forget") {
      const scripted = state.forgetScript.shift()?.(request);
      if (scripted !== undefined) {
        response.writeHead(scripted.status, Object.fromEntries(scripted.headers));
        return response.end(await scripted.text());
      }
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
      if (bearer === undefined || !access.has(bearer)) {
        return send(response, 401, { error: { code: "unauthenticated", message: "Sign in" } });
      }
      const { keys } = JSON.parse(body) as { keys: string[] };
      if (!Array.isArray(keys) || keys.length === 0 || keys.length > 50) {
        return send(response, 400, { error: { code: "invalid-request" } });
      }
      state.forgets.push(keys);
      const dropped = keys.filter((key) => state.waiting.delete(key));
      for (const key of keys) state.kept.delete(key);
      return send(response, 202, { id: randomBytes(8).toString("hex"), state: "pending", dropped });
    }
    if (url.pathname === "/capture") {
      const scripted = state.captureScript.shift()?.(request);
      if (scripted !== undefined) {
        response.writeHead(scripted.status, Object.fromEntries(scripted.headers));
        return response.end(await scripted.text());
      }
      const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
      if (bearer === undefined || !access.has(bearer)) {
        return send(response, 401, { error: { code: "unauthenticated", message: "Sign in" } });
      }
      const capture = JSON.parse(body);
      const turns = capture.turns.map((turn: { key: string; text: string }) => {
        const found = state.kept.get(turn.key);
        if (found === undefined) {
          state.kept.set(turn.key, { text: turn.text, writes: 1 });
          return { key: turn.key, status: "accepted", id: randomBytes(8).toString("hex") };
        }
        if (found.text !== turn.text) return { key: turn.key, status: "conflict" };
        return { key: turn.key, status: "same", id: "same" };
      });
      return send(response, 200, { turns });
    }
    return send(response, 404, { error: { code: "not-found" } });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
  Object.assign(state, {
    origin,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  });
  return state;
}

/**
 * The person's browser saying yes: follows the authorize redirect back to the listener.
 * `before` runs first with the real callback address, to try something else on the listener.
 */
export function browser(before?: (callback: URL) => Promise<void>) {
  return async (url: URL): Promise<void> => {
    const answer = await fetch(url, { redirect: "manual" });
    const location = answer.headers.get("location");
    if (location === null) throw new Error(`authorize answered ${answer.status}`);
    const callback = new URL(location);
    await before?.(callback);
    await fetch(callback);
  };
}

/** The MCP core's 403 for a capture that is off (apps/mcp-core/src/index.ts, captureRefusedBy). */
export function capture403(): Response {
  return Response.json(
    { error: { code: "capture-off", message: "Capture is off for this person or their business" } },
    { status: 403 },
  );
}
