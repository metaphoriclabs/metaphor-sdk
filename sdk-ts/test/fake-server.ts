// A local HTTP server that stands in for the Metaphor API in the SDK's tests. Each test queues
// the answers it wants, in order, and reads back every request the client sent. It listens on
// 127.0.0.1 alone and holds no real key.

import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** One request as the server saw it. */
export interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
}

/** One answer to give. `drop` closes the connection without answering. `delayMs` holds it. */
export interface Answer {
  readonly status?: number;
  readonly body?: unknown;
  readonly raw?: string;
  readonly headers?: Record<string, string>;
  readonly drop?: boolean;
  readonly delayMs?: number;
}

export interface FakeServer {
  readonly url: string;
  readonly seen: Seen[];
  /** Queues answers, given in the order requests arrive. */
  answer(...answers: Answer[]): void;
  close(): Promise<void>;
}

/** The answer to a request when none is queued: a 500 that names the test's own mistake. */
const UNQUEUED: Answer = {
  status: 500,
  body: { error: { code: "internal", message: "The test queued no answer for this request" } },
};

export async function startFakeServer(): Promise<FakeServer> {
  const queue: Answer[] = [];
  const seen: Seen[] = [];
  const server: Server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      seen.push({
        method: request.method ?? "",
        path: request.url ?? "",
        headers: request.headers,
        body: text === "" ? undefined : JSON.parse(text),
      });
      const answer = queue.shift() ?? UNQUEUED;
      const send = () => {
        if (answer.drop) {
          request.socket.destroy();
          return;
        }
        const payload =
          answer.raw ?? (answer.body === undefined ? "" : JSON.stringify(answer.body));
        response.writeHead(answer.status ?? 200, {
          ...(payload === "" ? {} : { "content-type": "application/json" }),
          ...answer.headers,
        });
        response.end(payload);
      };
      if (answer.delayMs) setTimeout(send, answer.delayMs);
      else send();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    seen,
    answer: (...answers) => queue.push(...answers),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** An API error body, as every refusal carries it. */
export const refusal = (code: string, message: string, extra: Record<string, unknown> = {}) => ({
  error: { code, message },
  ...extra,
});
