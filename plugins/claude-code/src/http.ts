// The one way the plugin talks to Metaphor over the network.
//
// Every request has a time limit, follows no redirect (a redirect could carry a token to
// another host) and names only the plugin's version in User-Agent. An address is used only
// when it is https, or http to this machine for tests and local servers.
//
// Errors say what failed by a fixed code. They never hold a token, a body or an address, so an
// error can be logged or shown as it is.

import { PLUGIN_VERSION } from "./version.ts";

/** How long one request may take, from sending to the whole answer. */
export const REQUEST_TIMEOUT_MS = 15_000;

/** The most of an answer read. Every answer the plugin reads is a few KiB. */
const MAX_ANSWER_BYTES = 256 * 1024;

export const USER_AGENT = `metaphor-claude-code/${PLUGIN_VERSION}`;

export type Fetch = typeof fetch;

/** Why a step of sign-in or sending failed. The code is all it carries. */
export class CaptureError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`Metaphor capture: ${code}`);
    this.name = "CaptureError";
    this.code = code;
  }
}

const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]", "localhost"]);

/** Whether `url` names this machine. */
export function isLoopback(url: URL): boolean {
  return LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * `text` as an address the plugin may send to: https, or http to this machine. No user or
 * password in it, and no fragment.
 */
export function safeUrl(text: unknown): URL | undefined {
  if (typeof text !== "string") return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.username !== "" || url.password !== "" || url.hash !== "") return undefined;
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopback(url)) return url;
  return undefined;
}

export interface Answer {
  readonly status: number;
  readonly headers: Headers;
  /** The body as JSON, or undefined when it is not JSON. */
  readonly json: unknown;
}

async function bodyOf(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (reader === undefined) return undefined;
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const next = await reader.read();
    if (next.done) break;
    size += next.value.byteLength;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel();
      return undefined;
    }
    parts.push(next.value);
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Sends one request. A network failure, a time-out or a redirect is `network`; any answer the
 * server gives comes back with its status.
 */
export async function request(
  fetchFn: Fetch,
  url: URL,
  init: { method: "GET" | "POST"; headers?: Record<string, string>; body?: string },
): Promise<Answer> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: init.method,
      headers: { "user-agent": USER_AGENT, accept: "application/json", ...init.headers },
      ...(init.body === undefined ? {} : { body: init.body }),
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch {
    throw new CaptureError("network");
  }
  // "manual" answers a redirect as 3xx (or an opaque 0 in a browser): never followed.
  if (response.status === 0 || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel();
    throw new CaptureError("redirected");
  }
  let json: unknown;
  try {
    json = await bodyOf(response);
  } catch {
    throw new CaptureError("network");
  }
  return { status: response.status, headers: response.headers, json };
}

/** A JSON object's own field, or undefined. */
export function fieldOf(value: unknown, name: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return Object.hasOwn(value, name) ? Reflect.get(value, name) : undefined;
}

/** A form body, as OAuth's token and revoke endpoints read one. */
export function form(fields: Record<string, string>): {
  headers: Record<string, string>;
  body: string;
} {
  return {
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(fields).toString(),
  };
}
