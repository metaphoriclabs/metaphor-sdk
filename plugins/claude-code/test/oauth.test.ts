import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { networkInterfaces } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CaptureError, request } from "../src/http.ts";
import { CALLBACK_PATH, listenLoopback, openerFor } from "../src/loopback.ts";
import {
  codeOf,
  discover,
  MAX_ACCESS_LIFETIME_S,
  originOf,
  pkcePair,
  REQUESTED_SCOPE,
  revoke,
  signIn,
} from "../src/oauth.ts";
import { browser, type FakeServer, fakeServer } from "./fake-server.ts";

let server: FakeServer;

beforeEach(async () => {
  server = await fakeServer();
});

afterEach(async () => {
  await server.close();
});

/** A GET to the listener with a Host header of our choosing. Resolves to the status. */
function get(port: number, path: string, host: string, method = "GET"): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: "127.0.0.1", port, path, method, headers: { host } },
      (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("PKCE and state", () => {
  it("makes an S256 challenge of a 43-character verifier", () => {
    const { verifier, challenge } = pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
    expect(pkcePair().verifier).not.toBe(verifier);
  });

  it("refuses a callback with the wrong state, and a wrong issuer", () => {
    const expected = {
      state: "right-state",
      issuer: "https://mcp.example/auth",
      issRequired: true,
    };
    const query = (fields: Record<string, string>) => new URLSearchParams(fields);
    expect(codeOf(query({ code: "c", state: "wrong-state", iss: expected.issuer }), expected)).toBe(
      undefined,
    );
    expect(codeOf(query({ code: "c", iss: expected.issuer }), expected)).toBe(undefined);
    expect(() =>
      codeOf(
        query({ code: "c", state: "right-state", iss: "https://evil.example/auth" }),
        expected,
      ),
    ).toThrow(CaptureError);
    expect(() => codeOf(query({ code: "c", state: "right-state" }), expected)).toThrow(
      "issuer-mismatch",
    );
    expect(() =>
      codeOf(
        query({ error: "access_denied", state: "right-state", iss: expected.issuer }),
        expected,
      ),
    ).toThrow("consent-refused");
    expect(codeOf(query({ code: "c", state: "right-state", iss: expected.issuer }), expected)).toBe(
      "c",
    );
  });

  it("refuses a callback that repeats state, iss, code or error, whichever comes first", () => {
    const expected = { state: "s", issuer: "https://mcp.example/auth", issRequired: false };
    const iss = encodeURIComponent(expected.issuer);
    for (const query of [
      "state=s&state=w&code=c",
      "state=w&state=s&code=c",
      `state=s&iss=${iss}&iss=https%3A%2F%2Fevil.example&code=c`,
      "state=s&code=a&code=b",
      "state=s&error=x&error=y",
    ]) {
      expect(codeOf(new URLSearchParams(query), expected)).toBeUndefined();
    }
    expect(codeOf(new URLSearchParams("state=s&code=c"), expected)).toBe("c");
  });
});

/** A fetch to the fake server whose token answers get `fields` laid over them. */
function tokenAnswer(fields: Record<string, unknown>): typeof fetch {
  return async (input, init) => {
    const answer = await fetch(input, init);
    if (!String(input).endsWith("/token") || answer.status !== 200) return answer;
    const body: unknown = await answer.json();
    if (typeof body !== "object" || body === null) throw new Error("no tokens");
    return Response.json({ ...body, ...fields });
  };
}

describe("the token answer", () => {
  it("refuses a scope that isn't a string, and takes one that is absent", async () => {
    await expect(
      signIn({
        origin: server.origin,
        open: browser(),
        fetch: tokenAnswer({ scope: ["capture"] }),
      }),
    ).rejects.toThrow("exchange-invalid");
    const grant = await signIn({
      origin: server.origin,
      open: browser(),
      fetch: tokenAnswer({ scope: undefined }),
    });
    expect(grant.refreshToken).toBe(server.issued[1]?.refreshToken);
  });

  it("refuses an expires_in that isn't a whole positive number of seconds", async () => {
    for (const expires of [1e308, "3600", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      await expect(
        signIn({
          origin: server.origin,
          open: browser(),
          fetch: tokenAnswer({ expires_in: expires }),
        }),
      ).rejects.toThrow("exchange-invalid");
    }
  });

  it("cuts a long access token life to a day", async () => {
    const grant = await signIn({
      origin: server.origin,
      open: browser(),
      now: () => 1_000,
      fetch: tokenAnswer({ expires_in: 10 * 365 * 24 * 3600 }),
    });
    expect(grant.accessExpiresAt).toBe(1_000 + MAX_ACCESS_LIFETIME_S * 1000);
    expect(MAX_ACCESS_LIFETIME_S).toBe(24 * 60 * 60);
  });
});

describe("the loopback listener", () => {
  it("binds 127.0.0.1 only and takes only its own Host, path and method", async () => {
    const listener = await listenLoopback({
      timeoutMs: 10_000,
      accept: (callback) => (callback.query.get("state") === "s" ? "the-code" : undefined),
    });
    const redirect = new URL(listener.redirectUri);
    expect(redirect.hostname).toBe("127.0.0.1");
    expect(redirect.pathname).toBe(CALLBACK_PATH);
    const port = Number(redirect.port);
    const host = `127.0.0.1:${port}`;

    // DNS rebinding: the right address under another name.
    expect(await get(port, "/callback?state=s", `evil.example:${port}`)).toBe(400);
    expect(await get(port, "/callback?state=s", `localhost:${port}`)).toBe(400);
    expect(await get(port, "/callback?state=s", host, "POST")).toBe(400);
    expect(await get(port, "/other?state=s", host)).toBe(404);
    // The target as sent, never normalised: no `..`, no absolute form, no encoded path.
    expect(await get(port, "/x/../callback?state=s", host)).toBe(404);
    expect(await get(port, "http://evil.example/callback?state=s", host)).toBe(404);
    expect(await get(port, `http://${host}/callback?state=s`, host)).toBe(404);
    expect(await get(port, "/%63allback?state=s", host)).toBe(404);
    expect(await get(port, "//callback?state=s", host)).toBe(404);
    expect(await get(port, "/callback?state=wrong", host)).toBe(400);

    // Not reachable from another interface of this machine.
    const external = Object.values(networkInterfaces())
      .flat()
      .find((address) => address !== undefined && address.family === "IPv4" && !address.internal);
    if (external !== undefined) {
      await expect(
        new Promise((resolve, reject) => {
          const req = httpRequest(
            { host: external.address, port, path: "/callback?state=s", timeout: 2_000 },
            resolve,
          );
          req.on("error", reject);
          req.on("timeout", () => req.destroy(new Error("timeout")));
          req.end();
        }),
      ).rejects.toThrow();
    }

    expect(await get(port, "/callback?state=s", host)).toBe(200);
    await expect(listener.code).resolves.toBe("the-code");
    // Single use: closed once answered.
    await expect(get(port, "/callback?state=s", host)).rejects.toThrow();
  });

  it("times out and closes", async () => {
    const listener = await listenLoopback({ timeoutMs: 50, accept: () => undefined });
    await expect(listener.code).rejects.toThrow("sign-in-timed-out");
    const port = Number(new URL(listener.redirectUri).port);
    await expect(get(port, "/callback", `127.0.0.1:${port}`)).rejects.toThrow();
  });

  it("opens the browser with the platform's own program and the address as one argument", () => {
    const url = new URL("https://console.example/auth/oauth2/authorize?a=1&b=$(touch x)");
    expect(openerFor("darwin", url)).toEqual({ file: "/usr/bin/open", args: [url.href] });
    expect(openerFor("linux", url)).toEqual({ file: "xdg-open", args: [url.href] });
    expect(openerFor("win32", url)?.args).toEqual(["url.dll,FileProtocolHandler", url.href]);
  });
});

describe("sign-in", () => {
  it("asks only for capture, proves PKCE and returns the grant", async () => {
    const grant = await signIn({ origin: server.origin, open: browser(), now: () => 1_000 });
    const asked = server.authorizeUrls[0]?.searchParams;
    expect(asked?.get("scope")).toBe(REQUESTED_SCOPE);
    expect(REQUESTED_SCOPE).toBe("capture offline_access");
    expect(asked?.get("code_challenge_method")).toBe("S256");
    expect(asked?.get("resource")).toBe(`${server.origin}/mcp`);
    expect(asked?.get("redirect_uri")).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect(grant.origin).toBe(server.origin);
    expect(grant.refreshToken).toBe(server.issued[0]?.refreshToken);
    expect(grant.accessExpiresAt).toBe(1_000 + 3_600_000);
    expect(grant.grantedAt).toBe(1_000);
  });

  it("refuses an attacker's callback with the wrong state, then takes the real one", async () => {
    let attacked = 0;
    const grant = await signIn({
      origin: server.origin,
      open: browser(async (callback) => {
        const forged = new URL(callback);
        forged.searchParams.set("state", "forged");
        forged.searchParams.set("code", "attacker-code");
        attacked = (await fetch(forged)).status;
      }),
    });
    expect(attacked).toBe(400);
    expect(grant.refreshToken).toBe(server.issued[0]?.refreshToken);
  });

  it("fails when the person narrows the grant to leave capture out", async () => {
    server.grantScope = "offline_access";
    await expect(signIn({ origin: server.origin, open: browser() })).rejects.toThrow(
      "capture-not-granted",
    );
  });

  it("fails when the verifier doesn't match the challenge", async () => {
    await expect(
      signIn({
        origin: server.origin,
        open: async (url) => {
          url.searchParams.set("code_challenge", pkcePair().challenge);
          await browser()(url);
        },
      }),
    ).rejects.toThrow("exchange-refused");
  });

  it("times out when the person never answers", async () => {
    await expect(
      signIn({ origin: server.origin, open: async () => {}, timeoutMs: 50 }),
    ).rejects.toThrow("sign-in-timed-out");
  });

  it("takes only https origins, or http to this machine", () => {
    expect(() => originOf("http://mcp.example")).toThrow("bad-origin");
    expect(() => originOf("https://mcp.example/path")).toThrow("bad-origin");
    expect(() => originOf("https://user:pw@mcp.example")).toThrow("bad-origin");
    expect(originOf("https://mcp.example").origin).toBe("https://mcp.example");
  });

  it("refuses metadata that sends tokens to another host", async () => {
    const lying: typeof fetch = async (input, init) => {
      const answer = await fetch(input, init);
      const body: unknown = await answer.json();
      if (typeof body !== "object" || body === null) throw new Error("no metadata");
      return Response.json({ ...body, token_endpoint: "https://evil.example/token" });
    };
    await expect(discover(lying, new URL(server.origin))).rejects.toThrow("metadata-invalid");
  });

  it("never follows a redirect", async () => {
    const redirecting: typeof fetch = async () =>
      new Response(null, { status: 307, headers: { location: "https://evil.example" } });
    await expect(request(redirecting, new URL(server.origin), { method: "GET" })).rejects.toThrow(
      "redirected",
    );
  });

  it("revokes the refresh token", async () => {
    const grant = await signIn({ origin: server.origin, open: browser() });
    expect(await revoke(fetch, grant)).toBe(true);
    expect(server.revoked).toEqual([grant.refreshToken]);
  });
});
