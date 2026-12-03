// The TypeScript SDK for the Metaphor API: remember, recall and forget, typed by
// @metaphoriclabs/contract.

import { type Client, type ClientOptions, makeClient, realWaits } from "./client.ts";

export type {
  ApiKeyList,
  CreateApiKey,
  ErrorCode,
  Forget,
  ForgetRequest,
  Health,
  Memory,
  MemoryList,
  NewApiKey,
  Recall,
  RecallRequest,
  WriteMemory,
  WrittenMemory,
} from "@metaphoriclabs/contract";
export type {
  CallOptions,
  Client,
  ClientOptions,
  ForgetOptions,
  ListMemoriesQuery,
  RememberInput,
  SpaceCallOptions,
  WaitOptions,
} from "./client.ts";
export { DEFAULT_BASE_URL } from "./client.ts";
export {
  type ApiErrorDetails,
  MetaphorApiError,
  MetaphorConnectionError,
  MetaphorError,
  MetaphorResponseError,
} from "./errors.ts";

/**
 * A client for the Metaphor API. It checks its options at once and throws a `TypeError` for one
 * it cannot use, without repeating the API key.
 */
export function createClient(options: ClientOptions): Client {
  return makeClient(options, realWaits);
}
