// The loopback redirect for the plugin's sign-in (RFC 8252, section 7.3), and the browser opener.
//
// The listener binds 127.0.0.1 only, on a port the system picks, and answers one path,
// `/callback`, to GET. It takes a request only from 127.0.0.1 and only when Host names exactly
// its own address and port, so a page in the browser can't reach it under another name (DNS
// rebinding). Every other request is refused and the listener keeps waiting. The first request
// whose state matches settles it, either way, and it closes; so does the time limit.
//
// The page it answers with says only whether to go back to the terminal. It holds nothing from
// the request.

import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { CaptureError } from "./http.ts";

export const CALLBACK_PATH = "/callback";

export interface Callback {
  readonly query: URLSearchParams;
}

export interface Listener {
  readonly redirectUri: string;
  /** The code, once a callback with the right state came; rejects on an error or time-out. */
  readonly code: Promise<string>;
  close(): void;
}

const LOOPBACK_PEERS: ReadonlySet<string> = new Set(["127.0.0.1", "::ffff:127.0.0.1"]);

function page(response: ServerResponse, status: number, text: string): void {
  response.writeHead(status, {
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  });
  response.end(text);
}

/**
 * Listens for the redirect. `accept` reads a callback's query: a code ends the wait, undefined
 * refuses it and waits on, a throw ends the wait with that error.
 */
export function listenLoopback(options: {
  timeoutMs: number;
  accept: (callback: Callback) => string | undefined;
}): Promise<Listener> {
  return new Promise((resolveListener, rejectListener) => {
    let settle: { resolve: (code: string) => void; reject: (error: Error) => void } | undefined;
    const code = new Promise<string>((resolve, reject) => {
      settle = { resolve, reject };
    });
    // A rejection nobody awaits yet must not crash the process; the caller awaits `code`.
    code.catch(() => {});
    let done = false;
    let timer: NodeJS.Timeout | undefined;
    let host = "";

    const server = createServer((request: IncomingMessage, response: ServerResponse) => {
      if (done) return page(response, 410, "This sign-in is finished. You can close this tab.");
      if (!LOOPBACK_PEERS.has(request.socket.remoteAddress ?? "")) {
        return page(response, 403, "Refused.");
      }
      if (request.method !== "GET" || request.headers.host !== host) {
        return page(response, 400, "Refused.");
      }
      // The target as sent, before any parser resolves `..`, decodes or takes an absolute form:
      // exactly the callback path, then a query or nothing.
      const target = request.url ?? "";
      if (target !== CALLBACK_PATH && !target.startsWith(`${CALLBACK_PATH}?`)) {
        return page(response, 404, "Not found.");
      }
      let url: URL;
      try {
        url = new URL(target, `http://${host}`);
      } catch {
        return page(response, 400, "Refused.");
      }
      if (url.pathname !== CALLBACK_PATH) return page(response, 404, "Not found.");
      let found: string | undefined;
      try {
        found = options.accept({ query: url.searchParams });
      } catch (error) {
        page(response, 400, "Sign-in did not finish. Go back to the terminal.");
        finish(response);
        settle?.reject(error instanceof CaptureError ? error : new CaptureError("callback"));
        return;
      }
      if (found === undefined) return page(response, 400, "Refused.");
      page(response, 200, "Signed in to Metaphor capture. You can close this tab.");
      finish(response);
      settle?.resolve(found);
    });

    /** Stops listening. Open connections close once `last`, the final answer, is sent. */
    function finish(last?: ServerResponse): void {
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      server.close();
      if (last === undefined || last.writableFinished) server.closeAllConnections();
      else last.once("finish", () => server.closeAllConnections());
    }

    server.on("error", () => {
      if (host === "") rejectListener(new CaptureError("listen-failed"));
    });
    server.listen({ host: "127.0.0.1", port: 0, exclusive: true }, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        rejectListener(new CaptureError("listen-failed"));
        return;
      }
      const { port }: AddressInfo = address;
      host = `127.0.0.1:${port}`;
      timer = setTimeout(() => {
        finish();
        settle?.reject(new CaptureError("sign-in-timed-out"));
      }, options.timeoutMs);
      timer.unref();
      resolveListener({
        redirectUri: `http://${host}${CALLBACK_PATH}`,
        code,
        close: () => {
          if (!done) {
            finish();
            settle?.reject(new CaptureError("sign-in-closed"));
          }
        },
      });
    });
  });
}

/** Opens an address in the person's browser. */
export type Opener = (url: URL) => Promise<void>;

/**
 * The platform's own opener and its arguments, the address given as one argument and never
 * through a shell. Windows' `start` is a shell built-in, so rundll32 opens it there instead.
 */
export function openerFor(
  platform: NodeJS.Platform,
  url: URL,
): { file: string; args: string[] } | undefined {
  switch (platform) {
    case "darwin":
      return { file: "/usr/bin/open", args: [url.href] };
    case "win32":
      return { file: "rundll32.exe", args: ["url.dll,FileProtocolHandler", url.href] };
    case "linux":
    case "freebsd":
    case "openbsd":
      return { file: "xdg-open", args: [url.href] };
    default:
      return undefined;
  }
}

/** Opens `url` with the platform's opener. Only https is ever opened. */
export const openBrowser: Opener = async (url) => {
  if (url.protocol !== "https:" && url.hostname !== "127.0.0.1") {
    throw new CaptureError("unsafe-url");
  }
  const opener = openerFor(process.platform, url);
  // No opener: the person opens the address onUrl gave them.
  if (opener === undefined) return;
  await new Promise<void>((resolve) => {
    const child = spawn(opener.file, opener.args, {
      shell: false,
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => resolve());
    child.on("spawn", () => {
      child.unref();
      resolve();
    });
  });
};
