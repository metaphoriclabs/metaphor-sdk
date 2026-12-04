# @metaphoriclabs/sdk

TypeScript SDK for the Metaphor API: remember, recall and forget, typed by `@metaphoriclabs/contract`. It needs Node.js 20 or later, or another runtime with `fetch`, `AbortSignal.any` and `crypto.randomUUID`.

## Install

```sh
npm install @metaphoriclabs/sdk
```

## Quick start

```ts
import { createClient } from "@metaphoriclabs/sdk";

const metaphor = createClient({
  apiKey: process.env.METAPHOR_API_KEY!,
  user: "customer-4821", // who your server acts for; leave out for a key held to one user
});

const written = await metaphor.remember("Prefers small pull requests");
await metaphor.memories.waitUntilWritten(written.id);

const { items } = await metaphor.recall("How do they like code reviews?");

const forget = await metaphor.forget({ memory_ids: [written.id] });
await metaphor.forgets.undo(forget.id); // until forget.undo_until
```

The SDK never reads the key from the environment itself. Pass it in, from wherever you keep secrets.

## Calls

| Call                                      | Route                                            |
| ----------------------------------------- | ------------------------------------------------ |
| `remember(text or memory)`                | `POST /v1/spaces/{space}/memories`               |
| `recall(question or request)`             | `POST /v1/spaces/{space}/recall`                 |
| `forget(request)`                         | `POST /v1/spaces/{space}/forget`                 |
| `memories.list(query)`                    | `GET /v1/spaces/{space}/memories`                |
| `memories.get(id)`                        | `GET /v1/spaces/{space}/memories/{id}`           |
| `memories.waitUntilWritten(id)`           | `memories.get` until the memory is written       |
| `forgets.get(id)`, `forgets.undo(id)`     | `GET …/forgets/{id}`, `POST …/forgets/{id}/undo` |
| `keys.create`, `keys.list`, `keys.revoke` | `/v1/keys`                                       |
| `health()`                                | `GET /health`, with no key                       |

Every space call goes to the client's `space` (`personal` by default) as its `user`. Pass `{ space, user }` as the last argument to change either for one call, and `{ signal }` to stop it.

## Writes are kept first, then written

`remember` answers once the API holds the memory, before it is written. Until it is, `memories.get` rejects with code `not-ready`. `memories.waitUntilWritten` asks until it is written, for up to 60 seconds by default. Nothing it does runs past that time, retries and waits included. A memory that could not be written in 24 hours, or for 7 days while the business's own provider key failed, rejects with `not-saved`: write it again.

## Errors

Every call rejects with one of these, all subclasses of `MetaphorError`:

- `MetaphorApiError`: the API refused the call. Read `status` and `code`, which is one of the contract's `ErrorCode`s or one added since, so treat a code you don't know by its status. `retryAfter` is the wait the API asked for, in seconds. `freesAt` (`open-forgets`), `limit` (`forgets-per-hour`) and `forget` (`forget-undone`) carry what those refusals add.
- `MetaphorConnectionError`: no answer came, or none within `timeoutMs`. A write may have been kept, and sending it again the same way is safe.
- `MetaphorResponseError`: the answer was not the shape the contract gives.

A bad option, such as a key with a space in it, throws a `TypeError` when the client is made. No error holds your API key.

## Retries

A call is sent again only where a second send does what the first did:

- A write sends the same source ID each time. Without a `source`, the SDK makes one (`api` and a new UUID) before the first send.
- A forget sends the same idempotency key each time. Pass `idempotencyKey` to set your own.
- `keys.create` is never sent again, since a second send would make a second key.

It waits out a 429 or 503 that names a `Retry-After` of 60 seconds or less, such as a space that is starting. A longer wait is returned as `retryAfter` rather than slept on. A 500, a gateway error or a dropped connection gets a short backoff with jitter. `maxRetries` (3 by default) caps the sends after the first.

## Options

| Option       | Default                       |                                                           |
| ------------ | ----------------------------- | --------------------------------------------------------- |
| `apiKey`     | required                      | Sent only as `Authorization: Bearer`.                     |
| `baseUrl`    | `https://api.metaphorlabs.io` | `https`, or `http` on this machine only.                  |
| `user`       | none                          | Sent as `metaphor-user`.                                  |
| `space`      | `personal`                    |                                                           |
| `maxRetries` | `3`                           | 0 to 10.                                                  |
| `timeoutMs`  | `60000`                       | For one send, answer included.                            |
| `fetch`      | the platform's                | To add headers, such as a proxy's, or to record requests. |

## Development

```sh
pnpm --filter @metaphoriclabs/sdk test
```

The tests run against a local fake of the API, never a real one.

## License

Apache-2.0
