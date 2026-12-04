import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";

export const Health = z.object({ status: z.literal("ok") }).openapi("Health");
export type Health = z.infer<typeof Health>;

export const healthRoute = createRoute({
  method: "get",
  path: "/health",
  summary: "Check the API is up",
  responses: {
    200: {
      description: "The API is up.",
      content: { "application/json": { schema: Health } },
    },
  },
});

/** Every code an answer that is not a success can carry. */
const ERROR_CODES = [
  "invalid-request",
  "unauthenticated",
  "forbidden",
  "not-found",
  "not-ready",
  "not-saved",
  "key-limit",
  "conflict",
  "forget-undone",
  "user-erased",
  "space-refused",
  "space-full",
  "too-large",
  "unsupported-media-type",
  "rate-limited",
  "open-forgets",
  "inbox-full",
  "internal",
  "unavailable",
] as const;

/**
 * The most forgets one space holds open at once. Each close of an undo window looks at every
 * open one, so this keeps a space's closes, and its starts after them, short.
 */
export const OPEN_FORGETS_LIMIT = 5_000;

/**
 * The most forgets one space makes in a clock hour (UTC), counting forgets that matched
 * nothing. Filling a space's OPEN_FORGETS_LIMIT then takes a day, not minutes.
 */
export const FORGETS_PER_HOUR = 200;

/**
 * How much one space holds accepted and not yet written: at most `messages` memories, taking
 * at most `bytes` of content between them. A write past either answers 429 `inbox-full`.
 */
export const INBOX_LIMITS = { messages: 1_000, bytes: 8 * 1024 * 1024 } as const;

/**
 * How long a space tries to write a memory it accepted before it stops and drops it, in
 * hours. A read of it then answers 404 `not-saved` for NOT_SAVED_KEPT_DAYS.
 */
export const WRITE_TRIES_HOURS = 24;

/**
 * How long a space that writes with the business's own provider key waits for that key to work
 * again, in days, once the provider refuses it or says it has no quota left. Its writes wait,
 * tried once an hour, for this long from the first refusal; then every one still waiting is
 * dropped together and answers `not-saved`.
 */
export const KEY_FAILED_DAYS = 7;

/** How many days a read of a memory that could not be saved answers `not-saved`. */
export const NOT_SAVED_KEPT_DAYS = 31;

/**
 * The name an MCP client gives a project's shared space, which every member of the project
 * remembers in, recalls from and forgets in: a remember's `about`, and the `from` of a recall's
 * line and a forget. The name is still to be settled.
 */
export const SHARED_SPACE_LABEL = "team";

/**
 * The HTTP status each code always comes with: one entry for every code in `ERROR_CODES`, and
 * no other. A code is never renamed or given another status: a client may branch on it. New
 * codes may be added, so a client treats one it does not know by its status alone.
 */
export const ERROR_STATUS = {
  "invalid-request": 400,
  unauthenticated: 401,
  forbidden: 403,
  "not-found": 404,
  "not-ready": 404,
  "not-saved": 404,
  "key-limit": 409,
  conflict: 409,
  "forget-undone": 409,
  "user-erased": 409,
  "space-refused": 409,
  "space-full": 409,
  "too-large": 413,
  "unsupported-media-type": 415,
  "rate-limited": 429,
  "open-forgets": 429,
  "inbox-full": 429,
  internal: 500,
  unavailable: 503,
} as const satisfies Record<(typeof ERROR_CODES)[number], number>;

/** What went wrong, as a fixed code. The status that comes with each is in `ERROR_STATUS`. */
export const ErrorCode = z.enum(ERROR_CODES).openapi("ErrorCode", {
  description: [
    "What went wrong. Each code always comes with the one HTTP status:",
    "",
    "- `invalid-request` (400): the request is not valid. `message` names the fields that are wrong.",
    "- `unauthenticated` (401): no valid API key was sent.",
    "- `forbidden` (403): the API key does not allow this.",
    "- `not-found` (404): no such route, or no such thing at it.",
    "- `not-ready` (404): the memory was accepted and is waiting to be written. Read it again in a few seconds.",
    `- \`not-saved\` (404): the memory was accepted, but could not be written in ${WRITE_TRIES_HOURS} hours, or the business's own provider key failed for ${KEY_FAILED_DAYS} days, so it was dropped and nothing of it is kept. Write it again. This answer is given for ${NOT_SAVED_KEPT_DAYS} days, then \`not-found\`.`,
    "- `key-limit` (409): the tenant or the user holds as many working keys as it may.",
    "- `conflict` (409): the request disagrees with what is kept, such as a source ID already used.",
    "- `forget-undone` (409): a forget sent again under an `Idempotency-Key` whose forget was undone. Nothing was taken.",
    "- `user-erased` (409): the acting user was erased after this request was let in. Nothing was done.",
    "- `space-refused` (409): the space cannot be served as it stands, such as a space whose tenant's settings changed in a way the space cannot follow. Nothing was done. Sending the request again will not help until the space is changed.",
    "- `space-full` (409): the space holds as much as it may, so the memory was not kept. Forgetting memories frees room only when their 30-day undo window closes.",
    "- `too-large` (413): the request body is too large.",
    "- `unsupported-media-type` (415): the body was not sent as `application/json`.",
    `- \`rate-limited\` (429): too many requests, or a space's ${FORGETS_PER_HOUR} forgets this hour. Wait the seconds \`Retry-After\` gives.`,
    `- \`open-forgets\` (429): the space holds ${OPEN_FORGETS_LIMIT.toLocaleString("en")} forgets open. \`frees_at\` says when the earliest one's undo window ends, at most 30 days away. Undoing a forget frees a place at once.`,
    `- \`inbox-full\` (429): the space holds ${INBOX_LIMITS.messages.toLocaleString("en")} memories, or ${INBOX_LIMITS.bytes / 1024 / 1024} MiB, accepted and not yet written. Nothing was kept. Wait the seconds \`Retry-After\` gives.`,
    "- `internal` (500): something went wrong. Try again.",
    "- `unavailable` (503): the request could not be checked or served. Try again. When `Retry-After` is sent, nothing was done: send the request again after that many seconds.",
    "",
    "New codes may be added. Treat one you do not know by its status.",
    "",
    "An SDK never sleeps on `Retry-After` for longer than 60 seconds. Past that, it returns the error with the time it may try again.",
  ].join("\n"),
});
export type ErrorCode = z.infer<typeof ErrorCode>;

/**
 * The body of every answer that is not a success. `code` is fixed and `message` is for people.
 * `code` is a string, not the enum, so a client made today still reads a code added later.
 */
export const ApiError = z
  .object({
    error: z.object({
      code: z.string().openapi({
        description:
          "One of `ErrorCode`, or a code added since. Treat a code you do not know by its status.",
      }),
      message: z.string(),
    }),
  })
  .openapi("Error");
export type ApiError = z.infer<typeof ApiError>;

const refused = (description: string) => ({
  description,
  content: { "application/json": { schema: ApiError } },
});

/** The answers any route that needs an API key can give. */
const keyed = {
  401: refused("No valid API key was sent."),
  403: refused("The API key does not allow this."),
  429: refused(
    "The API key sent more than 600 requests in a minute, the user's keys together more than 2000, or the tenant's keys together more than 6000. Wait the seconds `Retry-After` gives.",
  ),
  500: refused("Something went wrong. Try again."),
  503: refused("The request could not be checked. Try again."),
};

/** Every route but `/health` needs an API key, sent as `Authorization: Bearer <key>`. */
const security = [{ apiKey: [] }];

/**
 * What an API key may do. There is no scope that stands for all of them. `users:erase` names
 * the erase of an end user, whose route is not yet served: a key may carry it and reaches
 * nothing with it until then.
 */
export const Scope = z
  .enum(["memories:read", "memories:write", "memories:forget", "keys:manage", "users:erase"])
  .openapi("Scope", {
    description:
      "What an API key may do. There is no scope that stands for all of them. `users:erase` is for erasing an end user, a route not yet served: a key may carry it, and reaches nothing with it until then.",
  });
export type Scope = z.infer<typeof Scope>;

/** A time in UTC, as RFC 3339 writes it: `2027-01-31T09:30:00Z`. */
const Time = z.iso.datetime().openapi({ example: "2027-01-31T09:30:00Z" });

const KeyId = z
  .string()
  .regex(/^[0-9a-f]{16}$/)
  .openapi({ example: "9f2c4e6a8b0d1f35" });

/** An API key, without the key itself. Only a hash of the key is kept. */
export const ApiKey = z
  .object({
    id: KeyId,
    name: z.string(),
    scopes: z.array(Scope),
    user_id: z.string().nullable().openapi({
      description:
        "The one user the key may act for. Null for a key of the tenant's own server, and for a key whose user was erased.",
    }),
    held_to_user: z.boolean().openapi({
      description:
        "Whether the key was made for one user. A key whose user was erased is revoked and keeps `true` here, with `user_id` null and its name replaced, so nothing of the user's ID is left in it.",
    }),
    created_at: Time,
    expires_at: Time.nullable().openapi({ description: "Null for a key that never expires." }),
    revoked_at: Time.nullable().openapi({ description: "Null for a key that is not revoked." }),
    last_used_at: Time.nullable().openapi({
      description:
        "When the key last passed its check, to within an hour, even if the route's scopes then refused the request. Null for a key never used.",
    }),
    made_by: KeyId.nullable().openapi({
      description:
        "The ID of the key that made this one. Null for a key Metaphor made for the tenant. Revoking a key does not revoke the keys it made.",
    }),
  })
  .openapi("ApiKey");
export type ApiKey = z.infer<typeof ApiKey>;

/** A key that was just made. `key` is shown this once and cannot be read again. */
export const NewApiKey = ApiKey.extend({
  key: z.string().openapi({ description: "The key itself. It is shown once." }),
}).openapi("NewApiKey");
export type NewApiKey = z.infer<typeof NewApiKey>;

/** A field that is not one of these is refused, so a misspelt `expires_at` makes no key. */
/**
 * Visible ASCII but `"` and `\\`: what a user ID may hold. It is written without lookahead, which
 * the regex engines of Go and Rust lack, so an SDK made from the contract can check it as sent.
 */
const USER_TEXT = /^[!#-[\]-~]+$/;

/** A member's user ID starts with this. Metaphor issues them, so no request may send one. */
const MEMBER = "metaphor:";

/**
 * An end user's ID as a request names it: 1 to 256 characters of USER_TEXT, not starting with
 * MEMBER. The schema says so with `not`, and the parse checks it too.
 */
const endUserId = (message: string) =>
  z
    .string()
    .min(1)
    .max(256)
    .regex(USER_TEXT, message)
    .refine((id) => !id.startsWith(MEMBER), message)
    // `pattern` takes anything but text, so `not` names the type, or a null user would fail it.
    .openapi({ not: { type: "string", pattern: `^${MEMBER}` } });

/**
 * A key's name: letters, marks, numbers, punctuation and symbols of any script, with single
 * spaces between. It is the API's own pattern (packages/shared/src/key-name.ts), which checks
 * more than a pattern every SDK reads can say. A test holds the two the same.
 */
export const KEY_NAME_PATTERN = /^[\p{L}\p{M}\p{N}\p{P}\p{S}]+(?: [\p{L}\p{M}\p{N}\p{P}\p{S}]+)*$/u;

export const CreateApiKey = z
  .strictObject({
    // `.regex` would write the `u` flag into the document's pattern, which no SDK reads, so
    // the schema checks it by hand and the document names the pattern alone.
    name: z
      .string()
      .min(1)
      .max(64)
      .refine((name) => KEY_NAME_PATTERN.test(name), "A key's name is not one")
      .openapi({
        pattern: KEY_NAME_PATTERN.source,
        description:
          "Your label for the key: 1 to 64 letters, numbers, punctuation marks or symbols of any script, with single spaces between, in Unicode NFC. A character that draws nothing, such as a zero-width space or a Hangul filler, is refused.",
      }),
    scopes: z.array(Scope).min(1).max(Scope.options.length),
    user_id: endUserId(
      "A key's user is visible ASCII but \" and \\, and never a member's metaphor: ID.",
    )
      .nullable()
      .default(null)
      .openapi({
        description:
          'The one end user the key may act for: your own ID, 1 to 256 visible ASCII characters but `"` and `\\`, not starting with `metaphor:`. Null for a key of your own server.',
      }),
    expires_at: Time.nullable().default(null),
  })
  .openapi("CreateApiKey");
export type CreateApiKey = z.input<typeof CreateApiKey>;

export const ApiKeyList = z.object({ data: z.array(ApiKey) }).openapi("ApiKeyList");
export type ApiKeyList = z.infer<typeof ApiKeyList>;

export const createApiKeyRoute = createRoute({
  method: "post",
  path: "/v1/keys",
  summary: "Make an API key",
  description:
    "Needs `keys:manage`. The new key does no more than the key that asks: no scope that key lacks, no other user, and no later expiry. A tenant holds a limited number of working keys, and fewer for any one user.",
  security,
  request: {
    body: { required: true, content: { "application/json": { schema: CreateApiKey } } },
  },
  responses: {
    201: {
      description: "The key was made.",
      content: { "application/json": { schema: NewApiKey } },
    },
    400: refused("The request is not valid."),
    ...keyed,
    409: refused("The tenant or the user holds as many working keys as it may. Revoke one first."),
    413: refused("The request body is too large."),
    415: refused("The body was not sent as `application/json`."),
    429: refused(
      "The API key sent more than 600 requests in a minute, the user's keys together more than 2000, the tenant's keys together more than 6000, or the tenant's keys made as many keys as they may in 24 hours. Wait the seconds `Retry-After` gives.",
    ),
  },
});

export const listApiKeysRoute = createRoute({
  method: "get",
  path: "/v1/keys",
  summary: "List API keys",
  description:
    "Needs `keys:manage`. A key held to one user lists that user's keys. Revoked and expired keys are listed until their records are dropped.",
  security,
  responses: {
    200: {
      description: "The keys, oldest first.",
      content: { "application/json": { schema: ApiKeyList } },
    },
    ...keyed,
  },
});

export const revokeApiKeyRoute = createRoute({
  method: "delete",
  path: "/v1/keys/{key_id}",
  summary: "Revoke an API key",
  description:
    "Needs `keys:manage`. A revoked key is refused from then on and is never made good again. Revoking a revoked key changes nothing.",
  security,
  request: { params: z.object({ key_id: KeyId }) },
  responses: {
    204: { description: "The key is revoked." },
    ...keyed,
    404: refused("No such key."),
  },
});

// Contract v0: spaces, memories, recall, forget, groups and the erasure of a user.
//
// These routes are the shape the API grows into (stage-3-alpha D5 to D10). None is served
// yet, so none is in `routes` or in openapi.yaml. Each moves into `routes` in the pull
// request that serves it, which is when the API's tests start holding it to the router.
//
// Requests are strict: an unknown field or value is refused. Answers are open: a value a
// client does not know yet, such as a new status, is a plain string, so a client generated
// today keeps working when one is added.

/**
 * What a key of contract v0 may do: today's scopes and three more. A route that needs one of
 * the three is not served yet; each joins `Scope` when the first route that needs it is.
 *
 * A key held to a user can never have `spaces:manage`, `groups:manage` or
 * `memories:forget-others`, and with `users:erase` it can erase only its own user.
 */
export const ScopeV0 = z
  .enum([...Scope.options, "spaces:manage", "groups:manage", "memories:forget-others"])
  .openapi("ScopeV0");
export type ScopeV0 = z.infer<typeof ScopeV0>;

/** The most bytes each v0 request body may take. The API refuses a longer one with a 413. */
export const BODY_LIMITS = {
  putSpace: 64 * 1024,
  writeMemory: 512 * 1024,
  recall: 64 * 1024,
  forget: 16 * 1024,
  putGroup: 6 * 1024 * 1024,
  eraseUser: 1024,
} as const;

/** Every answer of v0 carries this header, so no copy of a memory is kept on the way. */
export const NO_STORE = "no-store";

/**
 * The start of every user ID Metaphor issues to a member (a person who signs in). An ID you
 * give for your own end user may not start with it, so the two kinds never meet.
 */
export const MEMBER_ID_PREFIX = "metaphor:";

/** Visible ASCII but `"` and `\`, so an ID travels in a header as sent and needs no escape. */
const PLAIN = /^[!#-[\]-~]+$/;

/**
 * A user: a member's ID that Metaphor issued, which starts with `metaphor:`, or your own ID
 * for an end user, which may not. An end user's ID is kept only on a key held to that user.
 */
export const UserId = z
  .string()
  .min(1)
  .max(256)
  .regex(PLAIN)
  .refine((value) => value !== MEMBER_ID_PREFIX, "`metaphor:` alone is not an ID.")
  .openapi("UserId", {
    description:
      "A member's ID, which Metaphor issued and which starts with `metaphor:`, or your own ID for an end user: 1 to 256 visible ASCII characters but `\"` and `\\`, not starting with `metaphor:`. Metaphor keeps an end user's ID as you send it only on a key held to that user. A service user's ID is issued by Metaphor, so it starts with `metaphor:` too.",
    example: "customer-4821",
  });
export type UserId = z.infer<typeof UserId>;

/** The header that names the user a request acts for. It is never written to a log. */
export const ACTING_USER_HEADER = "metaphor-user";

/**
 * Every space route acts for one user. A key held to a user acts for that user, and may send
 * the header only with the same ID. A key of your own server must send it. A request that
 * names no user is refused: it never means every user.
 */
const actingUser = z.object({
  [ACTING_USER_HEADER]: UserId.optional().openapi({
    param: {
      description:
        "The user this request acts for. Required for a key of your own server; a key held to a user may leave it out, or send that user's ID. A server key acts for a member only where the owner turned that on for the project, and each such request is recorded.",
    },
  }),
});

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;

/**
 * A space: `personal` for the acting user's own space, or the ID of a shared space. A
 * personal space always answers, empty until its user's first write, and is never named by
 * another user.
 */
export const SpaceId = z.string().regex(NAME).openapi("SpaceId", {
  description:
    "`personal` for the acting user's own space, or a shared space's ID: 1 to 63 lowercase letters, digits and hyphens, starting with a letter or digit. `personal` always answers: before the user's first write it holds nothing.",
  example: "personal",
});
export type SpaceId = z.infer<typeof SpaceId>;

/** A group of users in the key's project, as a request names it. */
export const GroupId = z
  .string()
  .regex(/^(api|console|slack|google|github):[A-Za-z0-9._-]{1,128}$/)
  .openapi("GroupId", {
    description:
      "Where the group's members come from, a colon, and its name: `api:` for a group your server keeps, `console:` for a team made in the console, `slack:`, `google:` or `github:` for one mirrored from that source. Answers may hold sources not listed here. A group ID is kept in history after an erase, so it must not hold personal data, such as a person's name.",
    example: "api:finance",
  });
export type GroupId = z.infer<typeof GroupId>;

/** One entry of an audience: a user, a group, or every member of the key's project. */
export const Principal = z
  .string()
  .regex(
    /^(?:project|user:[!#-[\]-~]{1,256}|group:(?:api|console|slack|google|github):[A-Za-z0-9._-]{1,128})$/,
    "Not `project`, `user:<user ID>` or `group:<group ID>`.",
  )
  // `user:metaphor:` names no one: a member's ID is never empty after its prefix.
  .refine(
    (entry) => entry !== `user:${MEMBER}`,
    "Not `project`, `user:<user ID>` or `group:<group ID>`.",
  )
  .openapi("Principal", {
    not: { const: `user:${MEMBER}` },
    description:
      "`user:<user ID>`, `group:<group ID>`, or `project` for every member of the key's project. End users, guests and service users are never in `project`. There is no entry for everyone, and none that denies.",
    example: "group:api:finance",
  });
export type Principal = z.infer<typeof Principal>;

/** Who may see a memory: a viewer who matches any one entry. */
export const Audience = z
  .array(Principal)
  .min(1)
  .max(100)
  .refine((list) => new Set(list).size === list.length, "An entry is listed twice.")
  .openapi("Audience", {
    uniqueItems: true,
    description:
      "Who may see a memory: 1 to 100 entries, and a viewer who matches any one of them may. A longer list belongs in a group.",
    example: ["user:customer-4821"],
  });
export type Audience = z.infer<typeof Audience>;

const next = z.string().nullable().openapi({
  description:
    "Send as `after` for the next page. Null on the last page. A page holds `limit` items unless it is the last.",
});

const page = z.strictObject({
  after: z.string().max(512).optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]?$|^100$/)
    .default("50")
    // A query parameter is text, so the parse takes plain digits alone, and an SDK sends a whole
    // number.
    .openapi({
      type: "integer",
      minimum: 1,
      maximum: 100,
      default: 50,
      description: "1 to 100, written in plain digits. 50 when left out.",
    }),
});

/**
 * A link as a request may send one: `http` or `https`, visible ASCII alone, and no user or
 * password before the host (no `@` there, and no `\\`, which a browser reads as `/`). The parse
 * checks it with a URL parser too.
 */
const URL_TEXT =
  /^https?:\/\/[\x21\x22\x24-\x2e\x30-\x3e\x41-\x5b\x5d-\x7e]+(?:[/?#][\x21-\x7e]*)?$/;

/** The URL parser's check of a link, asked after URL_TEXT and never used to change the text. */
const LINK = z.url({ protocol: /^https?$/ });

/** A memory space and the audience a write in it gets when it names none. */
export const Space = z
  .object({
    id: z.string(),
    kind: z.string().openapi({ description: "`personal` or `shared` today." }),
    default_audience: z.array(z.string()).nullable().openapi({
      description:
        "Null when a write that names no audience is seen by its writer alone. An entry naming an end user other than the acting user is left out: Metaphor keeps no other end user's ID as you send it, so it has none to show.",
    }),
    default_audience_omitted: z.int().openapi({
      description: "How many entries were left out of `default_audience`.",
    }),
    created_at: Time.nullable().openapi({
      description: "Null for a personal space before its first write.",
    }),
  })
  .openapi("Space");
export type Space = z.infer<typeof Space>;

export const SpaceList = z.object({ data: z.array(Space), next }).openapi("SpaceList");
export type SpaceList = z.infer<typeof SpaceList>;

/** A shared space's settings. They are fixed when the space is made. */
export const PutSpace = z
  .strictObject({
    default_audience: Audience.nullable().default(null).openapi({
      description:
        "The audience of a write that names none. Null, the default, means its writer alone.",
    }),
  })
  .openapi("PutSpace");
export type PutSpace = z.input<typeof PutSpace>;

/** Where a memory came from: the source, and the item's ID and link there. */
export const Source = z
  .strictObject({
    name: z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]{0,31}$/)
      .openapi({
        description:
          "The source: `api`, `slack`, `gmail`, `claude-code` or another name of yours. `capture` is kept for automatic capture, and a write under it is refused.",
        example: "api",
      }),
    id: z.string().min(1).max(256).regex(PLAIN).openapi({
      description:
        "The item's ID at the source. Writing the same source ID again with the same content changes nothing. Content is compared as it is kept, with credentials such as API keys hidden, so text that differs only in one counts as the same. With other content, it is refused with `conflict` until replacing an item is served. Once its memory is forgotten, the same content sent again changes nothing while the forget can be undone, and is then refused with `conflict`. Each author's source IDs are their own. The ID is kept sealed with its memory and erased with it. The memory's ID is made from it with a key of the space's own, and stays after the memory is forgotten, and in history after an erase; erasing the space deletes the key, so a guess at the source ID can no longer be checked against it. A memory written before its space had that key keeps an ID made with no key, which a guess can be checked against. So a source ID must not hold content or personal data: use the source's own ID, not a title, a sentence or a person's name.",
      example: "ticket-1042",
    }),
    // URL_TEXT is checked on the text as sent: z.url() trims it and drops tabs and line breaks
    // before its own checks, so it alone would take a link the document refuses.
    url: z
      .string()
      .max(2048)
      .regex(
        URL_TEXT,
        "A link is http or https, with no space, control character, user or password.",
      )
      .refine((text) => LINK.safeParse(text).success, "A link is an http or https URL.")
      .openapi({ format: "uri" })
      .nullable()
      .default(null)
      .openapi({
        description:
          "A link to the item at the source: `http` or `https` only, in visible ASCII, with no user or password. Not kept yet: a value other than null is refused.",
      }),
  })
  .openapi("Source");
export type Source = z.input<typeof Source>;

const MemoryId = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .openapi({
    description:
      "A memory's ID, made from its source with a key of its space's own. The same source gets a different ID in every space, and an ID names a memory only within its space. A write answers with it.",
    example: "4f1c9a7e2b8d06c3a5e9f17b20d4c8e6",
  });

/** A memory to keep, with where it came from and who may see it. */
export const WriteMemory = z
  .strictObject({
    content: z.string().min(1).max(32_000).regex(/\S/).openapi({
      description:
        "What to remember: up to 32,000 characters, not all of them white space. It is never written to a log.",
    }),
    source: Source,
    occurred_at: Time.nullable().default(null).openapi({
      description:
        "When it happened, which may be long before it is sent. Null means now. Not kept yet: a value other than null is refused.",
    }),
    audience: Audience.nullable().default(null).openapi({
      description:
        "Who may see it. Null takes the space's default: in a personal space, its user alone. A user may name themselves, groups they are in, and `project` when they are a member.",
    }),
    agent: z.string().regex(NAME).nullable().default(null).openapi({
      description:
        "The agent writing it for the acting user, if one is, such as `claude-code`. Not kept yet: a value other than null is refused.",
      example: "claude-code",
    }),
  })
  .openapi("WriteMemory");
export type WriteMemory = z.input<typeof WriteMemory>;

/** The answer to a write. It is the same whether the memory is new, replaced or unchanged. */
export const WrittenMemory = z
  .object({
    id: MemoryId,
    status: z.string().openapi({ description: "`accepted` today." }),
  })
  .openapi("WrittenMemory");
export type WrittenMemory = z.infer<typeof WrittenMemory>;

/**
 * A memory as the acting user may see it. A user can always read, list and forget what they
 * wrote themselves, whatever its audience, until they are removed from the project; recall
 * returns it only to its audience.
 */
export const Memory = z
  .object({
    id: MemoryId,
    content: z.string(),
    source: z.object({
      name: z.string().nullable().openapi({
        description:
          "The source's name, as it was written. Null for a memory written before sources were kept, or written from the console's playground.",
      }),
      id: z.string().nullable().openapi({
        description:
          "The item's ID at the source, as it was written. It is kept with the memory and erased with it. Null when `name` is.",
      }),
      url: z.string().nullable(),
    }),
    author: z.object({
      user_id: z.string().nullable().openapi({
        description:
          "Null when the author is an end user other than the acting user: Metaphor keeps no other end user's ID as you send it, so it has none to show.",
      }),
      agent: z.string().nullable().openapi({ description: "The agent that wrote it, if any." }),
    }),
    audience: z.array(z.string()).openapi({
      description:
        "Who may see it. An entry naming an end user other than the acting user is left out, for the same reason.",
    }),
    audience_omitted: z.int().openapi({
      description: "How many entries were left out of `audience`.",
    }),
    occurred_at: Time,
    received_at: Time,
    status: z.string().openapi({
      description:
        "`stored`: kept. It is the one value served today, and does not say whether the memory is ready for recall. Other values may be added.",
    }),
    last_recalled_at: Time.nullable().openapi({
      description:
        "When a recall last returned it, to the minute. Null when none has in the last 90 days. Forgetting it clears this, and an undo does not bring it back.",
    }),
  })
  .openapi("Memory");
export type Memory = z.infer<typeof Memory>;

export const MemoryList = z.object({ data: z.array(Memory), next }).openapi("MemoryList");
export type MemoryList = z.infer<typeof MemoryList>;

/** The most lines a recall may be asked to return. */
export const RECALL_LIMIT_MAX = 200;

/** A question for recall, and how much it may return. */
export const RecallRequest = z
  .strictObject({
    question: z.string().min(1).max(4000).openapi({
      description: "The question, in the user's words. It is never written to a log.",
    }),
    budget: z.int().min(100).max(10_000).default(2000).openapi({
      description: "The most tokens the answer's lines may take together.",
    }),
    limit: z.int().min(1).max(RECALL_LIMIT_MAX).optional().openapi({
      description:
        "The most lines to return: the first `limit` of the lines the budget allows, in their order. Unset, every line the budget allows is returned.",
    }),
    min_relevance: z.number().min(0).max(1).optional().openapi({
      description:
        "Leave out each line whose `relevance` is under this. A line whose relevance is null is kept. Unset, no line is left out for its relevance.",
    }),
  })
  .openapi("RecallRequest");
export type RecallRequest = z.input<typeof RecallRequest>;

/** One line of context for the question, and the memories it was made from. */
export const RecallItem = z
  .object({
    text: z.string(),
    heading: z.string().nullable(),
    occurred_at: Time.nullable().openapi({ description: "When it happened, if known." }),
    memory_ids: z.array(MemoryId).max(20).openapi({
      description:
        "Up to 20 of the memories this line was made from, each one a memory the user can see. The newest come first, by the minute each was written. Memories written in the same minute come in order of ID, not the order they were written. A line about an earlier version can name a memory a newer one replaced, which a list leaves out and a read by ID answers `not-found`.",
    }),
    relevance: z.number().min(0).max(1).nullable().openapi({
      description:
        "How closely the line matches the question, from 0 to 1. A line brought in with another, such as an earlier version of a fact or the reply to a request, has the relevance of the line that brought it. Null for a line placed by time, by quoted words or as structure, such as the session's latest turns. It is not a probability, and the lines are already in the order to read them.",
    }),
  })
  .openapi("RecallItem");
export type RecallItem = z.infer<typeof RecallItem>;

export const Recall = z.object({ items: z.array(RecallItem) }).openapi("Recall");
export type Recall = z.infer<typeof Recall>;

/** What to forget. */
export const ForgetRequest = z
  .union([
    z.strictObject({
      what: z.string().min(1).max(1000).openapi({
        description: "In the user's own words, such as `my phone number`.",
      }),
    }),
    z.strictObject({
      memory_ids: z.array(MemoryId).min(1).max(100).openapi({
        description:
          "The memories to forget. An ID that names no memory the acting user can forget is passed over without an error, and the answer reads the same.",
      }),
    }),
    z.strictObject({
      source: Source.pick({ name: true, id: true }),
      author: UserId.optional(),
    }),
    z.strictObject({ author: UserId }),
  ])
  .openapi("ForgetRequest", {
    description:
      "One of: `what`, in the user's words; `memory_ids`; `source`, every version of one item, with `author` when another user wrote it; or `author`, everything one user wrote in the space. Served today: `memory_ids`, and `source` without `author`, in the `personal` space. The others are refused with `invalid-request` until they are served.",
  });
export type ForgetRequest = z.infer<typeof ForgetRequest>;

const ForgetId = z
  .string()
  .regex(/^[0-9a-f]{32}$/)
  .openapi({ example: "b7e04c2a9d3f18e6c5a0f29d4b81e7c3" });

/**
 * Where a forget stands. It reads the same whether or not the forget found anything, so it
 * never tells a user what they could not see.
 */
export const Forget = z
  .object({
    id: ForgetId,
    state: z.string().openapi({
      description:
        "Where what this forget took stands. `open`: gone from recall, and can be undone until `undo_until`. `undone`: brought back. `closed`: the undo window has closed and nothing of it can be read. `erased`: every key that could open a copy of it is destroyed too.",
    }),
    undo_until: Time.nullable(),
    erased_at: Time.nullable().openapi({
      description: "When every key that could open a copy is, or will be, destroyed.",
    }),
  })
  .openapi("Forget");
export type Forget = z.infer<typeof Forget>;

/**
 * The answer to a forget sent again under an idempotency key whose forget was undone. It is
 * a refusal, so a client that reads only the status never takes it for a forget made.
 */
export const ForgetUndoneError = ApiError.extend({
  forget: Forget.openapi({
    description: "The forget the key was first sent with, which was undone.",
  }),
}).openapi("ForgetUndoneError");
export type ForgetUndoneError = z.infer<typeof ForgetUndoneError>;

/** The answer to an erasure, which cannot be undone. */
export const Erasure = z
  .object({
    erased_at: Time.openapi({
      description:
        "From the answer, nothing it held can be read. By this time every key that could open a copy of what it held is destroyed too. The route says what else stays, and for how long.",
    }),
  })
  .openapi("Erasure");
export type Erasure = z.infer<typeof Erasure>;

/** A group your server keeps: its whole member list, under a version. */
export const PutGroup = z
  .strictObject({
    members: z.array(UserId).max(10_000).openapi({
      description: "Every member, up to 10,000. It replaces the list the group had.",
    }),
    version: z.int().min(1).openapi({
      description:
        "Higher than the last version sent to replace the list, or equal with the same members to say it has not changed. A lower version changes nothing, so a late list never undoes a newer one.",
    }),
  })
  .openapi("PutGroup");
export type PutGroup = z.infer<typeof PutGroup>;

export const Group = z
  .object({
    id: z.string(),
    member_count: z.int().openapi({
      description:
        "How many members it has. The members are not listed: Metaphor keeps no end user's ID in a group as you send it.",
    }),
    version: z.int(),
    synced_at: Time.nullable().openapi({
      description:
        "When its members were last sent or read. A group that is not a `console:` team and has not synced for 24 hours gives nobody access until it does. Null for a `console:` team.",
    }),
  })
  .openapi("Group");
export type Group = z.infer<typeof Group>;

export const GroupList = z.object({ data: z.array(Group), next }).openapi("GroupList");
export type GroupList = z.infer<typeof GroupList>;

/** An end user to erase. A member is removed in the console instead (stage-3-alpha D7). */
export const EraseUser = z
  .strictObject({
    user_id: endUserId("A member is removed in the console, not erased here.").openapi({
      description: "An end user's ID. A member's, which starts with `metaphor:`, is refused.",
    }),
  })
  .openapi("EraseUser");
export type EraseUser = z.infer<typeof EraseUser>;

const spaceParams = z.object({ space_id: SpaceId });
const sharedSpaceParams = z.object({
  space_id: z
    .string()
    .regex(NAME)
    .refine((name) => name !== "personal", "`personal` is not a shared space.")
    .openapi({
      not: { const: "personal" },
      description: "A shared space's name. `personal` is not one.",
      example: "support",
    }),
});

/** The answers every space route can give, beyond those of any keyed route. */
const acting = {
  ...keyed,
  400: refused("The request is not valid, or names no user to act for."),
  403: refused("The API key does not allow this, or not for this user."),
  404: refused("No such shared space."),
};

const tooLarge = (bytes: number) =>
  refused(`The request body is longer than ${bytes.toLocaleString("en")} bytes.`);

const json = refused("The body was not sent as `application/json`.");

/** What every space route says of `space-refused`, which any of them can answer. */
const SPACE_REFUSED =
  "`space-refused`: the space cannot be served as it stands. Nothing was done. Sending the request again will not help.";

/** A space route's 409 when `user-erased` and `space-refused` are its only ones. */
const erasedOrRefused = refused(
  `\`user-erased\`: the acting user was erased after the request was let in. Nothing was done. ${SPACE_REFUSED}`,
);

export const listSpacesRoute = createRoute({
  method: "get",
  path: "/v1/spaces",
  summary: "List spaces",
  description:
    "Needs `memories:read`. The spaces in the key's project the acting user can open, `personal` first. A member sees every shared space; an end user or a guest sees only the shared spaces whose default audience names them or a group they are in. Every space route answers a shared space the acting user may not open as if it did not exist.",
  security,
  request: { headers: actingUser, query: page },
  responses: {
    200: {
      description: "A page of spaces.",
      content: { "application/json": { schema: SpaceList } },
    },
    ...acting,
  },
});

export const putSpaceRoute = createRoute({
  method: "put",
  path: "/v1/spaces/{space_id}",
  summary: "Make a shared space",
  description: `Needs \`spaces:manage\`. Makes the shared space if it does not exist; sent again with the same settings, it changes nothing. A space's settings never change, and an erased space's ID is never used again. \`personal\` cannot be made. The body may be up to ${BODY_LIMITS.putSpace.toLocaleString("en")} bytes.`,
  security,
  request: {
    headers: actingUser,
    params: sharedSpaceParams,
    body: { required: true, content: { "application/json": { schema: PutSpace } } },
  },
  responses: {
    200: {
      description: "The space existed with these settings.",
      content: { "application/json": { schema: Space } },
    },
    201: { description: "The space was made.", content: { "application/json": { schema: Space } } },
    ...acting,
    409: refused("The space exists with other settings, or was erased."),
    413: tooLarge(BODY_LIMITS.putSpace),
    415: json,
  },
});

export const deleteSpaceRoute = createRoute({
  method: "delete",
  path: "/v1/spaces/{space_id}",
  summary: "Erase a shared space",
  description:
    "Needs `spaces:manage`. Erases the shared space and everything in it. It cannot be undone; sent again, it answers the same. A personal space is erased with its user.",
  security,
  request: { headers: actingUser, params: sharedSpaceParams },
  responses: {
    202: {
      description: "Nothing of the space can be read.",
      content: { "application/json": { schema: Erasure } },
    },
    ...acting,
  },
});

export const writeMemoryRoute = createRoute({
  method: "post",
  path: "/v1/spaces/{space_id}/memories",
  summary: "Write a memory",
  description: `Needs \`memories:write\`. Answers once the memory is kept, before it is ready for recall. The space writes it in order behind the memories accepted before it, usually within seconds. Until then, reading it answers 404 \`not-ready\`, and recall does not return it. A memory the space cannot write in ${WRITE_TRIES_HOURS} hours is dropped, and reading it answers 404 \`not-saved\`. A business that brings its own provider key and whose key fails has its writes wait, tried once an hour, for ${KEY_FAILED_DAYS} days before they are dropped. A space holds at most ${INBOX_LIMITS.messages.toLocaleString("en")} memories, or ${INBOX_LIMITS.bytes / 1024 / 1024} MiB, accepted and not yet written; past that a write answers 429 \`inbox-full\` and keeps nothing. The acting user is its author. An audience naming a group that does not exist and one naming a group the user is not in are refused the same. The body may be up to ${BODY_LIMITS.writeMemory.toLocaleString("en")} bytes.`,
  security,
  request: {
    headers: actingUser,
    params: spaceParams,
    body: { required: true, content: { "application/json": { schema: WriteMemory } } },
  },
  responses: {
    202: {
      description:
        "The memory is kept. The same source and content sent again changes nothing, and a memory forgotten since stays forgotten.",
      content: { "application/json": { schema: WrittenMemory } },
    },
    ...acting,
    409: refused(
      `\`conflict\`: the source ID is already used, by other content or by a memory forgotten past undoing. Replacing an item is not served yet. \`user-erased\`: the acting user was erased after the request was let in. Nothing was kept. \`space-full\`: the space holds as much as it may. Nothing was kept. Forgetting memories frees room only when their 30-day undo window closes. ${SPACE_REFUSED}`,
    ),
    413: tooLarge(BODY_LIMITS.writeMemory),
    415: json,
    429: refused(
      `\`rate-limited\`: the API key sent more than 600 requests in a minute, the user's keys together more than 2000, or the tenant's keys together more than 6000. \`inbox-full\`: the space holds ${INBOX_LIMITS.messages.toLocaleString("en")} memories, or ${INBOX_LIMITS.bytes / 1024 / 1024} MiB, accepted and not yet written. Nothing was kept. Either way, wait the seconds \`Retry-After\` gives.`,
    ),
    503: refused(
      "The request could not be checked, or the tenant is not set up to take memories yet. Try again later.",
    ),
  },
});

export const listMemoriesRoute = createRoute({
  method: "get",
  path: "/v1/spaces/{space_id}/memories",
  summary: "List memories",
  description:
    "Needs `memories:read`. The memories in the space the acting user can see or wrote, newest first, optionally only one agent's. A memory a newer one replaced is left out.",
  security,
  request: {
    headers: actingUser,
    params: spaceParams,
    query: page.extend({ agent: z.string().regex(NAME).optional() }),
  },
  responses: {
    200: {
      description: "A page of memories.",
      content: { "application/json": { schema: MemoryList } },
    },
    ...acting,
    409: erasedOrRefused,
  },
});

export const getMemoryRoute = createRoute({
  method: "get",
  path: "/v1/spaces/{space_id}/memories/{memory_id}",
  summary: "Read a memory",
  description:
    "Needs `memories:read`. A memory the acting user can neither see nor wrote answers as if it did not exist. So does one that was forgotten or that a newer one replaced, though a recall line about an earlier version can still name a replaced memory's ID.",
  security,
  request: { headers: actingUser, params: spaceParams.extend({ memory_id: MemoryId }) },
  responses: {
    200: { description: "The memory.", content: { "application/json": { schema: Memory } } },
    ...acting,
    404: refused(
      `\`not-found\`: no such memory, or no such shared space. \`not-ready\`: the memory was accepted and is waiting to be written; read it again in a few seconds. \`not-saved\`: the memory was accepted but could not be written in ${WRITE_TRIES_HOURS} hours, or the business's own provider key failed for ${KEY_FAILED_DAYS} days, so it was dropped and nothing of it is kept; write it again. \`not-saved\` is answered for ${NOT_SAVED_KEPT_DAYS} days, then \`not-found\`.`,
    ),
    409: erasedOrRefused,
  },
});

export const recallRoute = createRoute({
  method: "post",
  path: "/v1/spaces/{space_id}/recall",
  summary: "Recall",
  description: `Needs \`memories:read\`. The context for a question from one space. Recall never returns a memory the user cannot see, or anything made from one. The body may be up to ${BODY_LIMITS.recall.toLocaleString("en")} bytes.`,
  security,
  request: {
    headers: actingUser,
    params: spaceParams,
    body: { required: true, content: { "application/json": { schema: RecallRequest } } },
  },
  responses: {
    200: {
      description:
        "The lines, in the order they are best read. None when nothing in the space answers the question.",
      content: { "application/json": { schema: Recall } },
    },
    ...acting,
    409: erasedOrRefused,
    413: tooLarge(BODY_LIMITS.recall),
    415: json,
    503: refused(
      "The request could not be checked, or the tenant is not set up to recall yet. Try again later.",
    ),
  },
});

/** The header that makes a forget sent again the same forget. */
export const IDEMPOTENCY_KEY_HEADER = "idempotency-key";

const forgetHeaders = actingUser.extend({
  [IDEMPOTENCY_KEY_HEADER]: z
    .string()
    .regex(/^[\x21-\x7e]{1,255}$/)
    .optional()
    .openapi({
      param: {
        description:
          "1 to 255 visible ASCII characters, such as a UUID. A forget sent again in the same space with the same key and the same memories is the same forget: it takes nothing more and answers where the first one stands now, under its ID, for as long as the space is kept. If that forget was undone, it answers 409 `forget-undone` and takes nothing: send a new key to forget again. The same key with other memories is another forget. Without it, each forget sent is a new one, so a forget sent again after its answer was lost has another ID, and only the first can undo what was taken.",
      },
    }),
});

/**
 * The answer to a forget refused because its space holds OPEN_FORGETS_LIMIT forgets open. It
 * gives a time, not a wait: the earliest window can end up to 30 days away, longer than a
 * client should sleep on a request.
 */
export const OpenForgetsError = ApiError.extend({
  frees_at: Time.openapi({
    description:
      "When the earliest open forget's undo window ends, which frees a place. Undoing a forget frees one at once.",
  }),
}).openapi("OpenForgetsError");
export type OpenForgetsError = z.infer<typeof OpenForgetsError>;

/**
 * The answer to a forget refused because its space made FORGETS_PER_HOUR forgets this clock
 * hour. Its code is `rate-limited`, shared with the per-minute limits, so `limit` tells the
 * two apart for a client that must say which it met; the message is for people and may change.
 */
export const ForgetsPerHourError = ApiError.extend({
  limit: z.string().openapi({
    description: `Which limit was met. \`forgets-per-hour\`: the space made ${FORGETS_PER_HOUR} forgets this clock hour (UTC). A string, not a closed list, so a client made today still reads a limit added later. The per-minute limits send no \`limit\`.`,
  }),
}).openapi("ForgetsPerHourError");
export type ForgetsPerHourError = z.infer<typeof ForgetsPerHourError>;

export const forgetRoute = createRoute({
  method: "post",
  path: "/v1/spaces/{space_id}/forget",
  summary: "Forget",
  description: `Needs \`memories:forget\`, which reaches only what the acting user wrote. \`memories:forget-others\` reaches what others wrote too, by \`memory_ids\`, \`source\` or \`author\`, whether or not the acting user can see it; each such forget is recorded and shown to the author. \`what\` always reaches only the acting user's own writing. What a forget reaches leaves recall at once, with every memory made from it, and can be brought back until the undo window closes. It answers the same whether or not anything matched. A forget by \`memory_ids\` or \`source\` takes the memories named and what was made from them, and nothing else: the same number or fact in another memory stays until that memory is forgotten too, as does the reply to a forgotten message unless it is named too. A memory another forget has already taken is passed over: if that forget is undone, the memory comes back, and this one does not hold it. A space holds at most ${OPEN_FORGETS_LIMIT.toLocaleString("en")} forgets open at once, counting forgets that matched nothing: a forget past that answers 429 \`open-forgets\` and changes nothing, for at most 30 days, until the earliest open forget's undo window ends. \`frees_at\` gives that time. Undoing a forget frees a place at once. A space also makes at most ${FORGETS_PER_HOUR} forgets in a clock hour (UTC), counting forgets that matched nothing: past that a forget answers 429 \`rate-limited\`, changes nothing, and \`Retry-After\` gives the seconds until the hour ends. Undoing a forget gives back no place in the hour. A forget sent again under an \`Idempotency-Key\` already honoured is answered as before and is not counted. One whose forget was undone answers 409 \`forget-undone\` with that forget, and takes nothing. Reading or undoing a forget is never refused for it. The body may be up to ${BODY_LIMITS.forget.toLocaleString("en")} bytes.`,
  security,
  request: {
    headers: forgetHeaders,
    params: spaceParams,
    body: { required: true, content: { "application/json": { schema: ForgetRequest } } },
  },
  responses: {
    202: {
      description: "The forget is under way.",
      content: { "application/json": { schema: Forget } },
    },
    ...acting,
    409: {
      description: `\`forget-undone\`: the forget was sent again under an \`Idempotency-Key\` whose forget was undone. Nothing was taken. \`forget\` is that forget. Send a new key to forget again. \`user-erased\`: the acting user was erased after the request was let in. Nothing was taken. ${SPACE_REFUSED}`,
      content: { "application/json": { schema: z.union([ForgetUndoneError, ApiError]) } },
    },
    413: tooLarge(BODY_LIMITS.forget),
    415: json,
    429: {
      description: `\`rate-limited\`: the API key sent more than 600 requests in a minute, the user's keys together more than 2000, or the tenant's keys together more than 6000, or the space made ${FORGETS_PER_HOUR} forgets this clock hour, when \`limit\` is \`forgets-per-hour\`. Wait the seconds \`Retry-After\` gives. \`open-forgets\`: the space holds ${OPEN_FORGETS_LIMIT.toLocaleString("en")} forgets open, and \`frees_at\` says when a place frees. It sends no \`Retry-After\`.`,
      content: {
        "application/json": { schema: z.union([OpenForgetsError, ForgetsPerHourError, ApiError]) },
      },
    },
    503: refused(
      "The request could not be checked, or the tenant is not set up for this space yet. Try again later. A forget naming a memory that is still waiting to be written first waits for it; when that takes too long, nothing is taken and `Retry-After` gives the seconds to wait before sending the forget again.",
    ),
  },
});

const forgetParams = spaceParams.extend({ forget_id: ForgetId });

export const getForgetRoute = createRoute({
  method: "get",
  path: "/v1/spaces/{space_id}/forgets/{forget_id}",
  summary: "Read a forget",
  description: "Needs `memories:forget`. Only the user who asked for a forget can read it.",
  security,
  request: { headers: actingUser, params: forgetParams },
  responses: {
    200: {
      description: "Where the forget stands.",
      content: { "application/json": { schema: Forget } },
    },
    ...acting,
    404: refused("No such forget, or no such shared space."),
    409: erasedOrRefused,
    503: refused("The request could not be checked. Try again later."),
  },
});

export const undoForgetRoute = createRoute({
  method: "post",
  path: "/v1/spaces/{space_id}/forgets/{forget_id}/undo",
  summary: "Undo a forget",
  description:
    "Needs the scope the forget needed. Only the user who asked for a forget can undo it. Brings back what this forget took while its undo window is open, and nothing another forget took. A message held aside because it said a number a forget asked not to learn again is not brought back by this undo: the answer covers this forget alone. After that it changes nothing and answers where the forget stands.",
  security,
  request: { headers: actingUser, params: forgetParams },
  responses: {
    200: {
      description: "Where the forget stands now.",
      content: { "application/json": { schema: Forget } },
    },
    ...acting,
    404: refused("No such forget, or no such shared space."),
    409: erasedOrRefused,
    503: refused("The request could not be checked. Try again later."),
  },
});

const groupParams = z.object({
  group_id: z
    .string()
    .regex(/^api:[A-Za-z0-9._-]{1,128}$/)
    .openapi({ description: "An `api:` group's ID.", example: "api:finance" }),
});

/** The answers every group route can give. A key held to a user cannot manage groups. */
const managing = {
  ...keyed,
  403: refused("The API key does not allow this, or is held to a user."),
};

export const putGroupRoute = createRoute({
  method: "put",
  path: "/v1/groups/{group_id}",
  summary: "Set a group's members",
  description: `Needs \`groups:manage\`. Makes the group, or replaces its whole member list. Only an \`api:\` group can be set here: the others follow their source. A deleted group's ID is never used again. The body may be up to ${BODY_LIMITS.putGroup.toLocaleString("en")} bytes.`,
  security,
  request: {
    params: groupParams,
    body: { required: true, content: { "application/json": { schema: PutGroup } } },
  },
  responses: {
    200: {
      description: "The group as it now stands.",
      content: { "application/json": { schema: Group } },
    },
    ...managing,
    400: refused("The request is not valid."),
    409: refused("The version is the last one with other members, or the group was deleted."),
    413: tooLarge(BODY_LIMITS.putGroup),
    415: json,
  },
});

export const listGroupsRoute = createRoute({
  method: "get",
  path: "/v1/groups",
  summary: "List groups",
  description: "Needs `groups:manage`. The groups in the key's project.",
  security,
  request: { query: page },
  responses: {
    200: {
      description: "A page of groups.",
      content: { "application/json": { schema: GroupList } },
    },
    ...managing,
  },
});

export const deleteGroupRoute = createRoute({
  method: "delete",
  path: "/v1/groups/{group_id}",
  summary: "Delete a group",
  description:
    "Needs `groups:manage`. Only an `api:` group. From then it gives nobody access, through every audience that names it. Sent again, or for a group that never was, it answers the same, and the ID is never used again.",
  security,
  request: { params: groupParams },
  responses: {
    204: { description: "No such group gives access." },
    ...managing,
  },
});

export const eraseUserRoute = createRoute({
  method: "post",
  path: "/v1/users/erase",
  summary: "Erase an end user",
  description: `Needs \`users:erase\`; a key held to a user may erase only that user. Only an end user: a member is removed in the console, where their private memories are hidden at once and erased 30 days later. Erases the user's personal space and everything they wrote in the key's project, takes them out of every group, revokes every key held to them and removes their ID from those keys' records. It cannot be undone, and it answers the same whether or not the user had anything. The ID is sent in the body so it never appears in a URL. The body may be up to ${BODY_LIMITS.eraseUser.toLocaleString("en")} bytes.

A request for the user that is in flight when the erase runs may fail, or is answered 409 \`user-erased\` if it reaches their space after the erase: nothing it asked for is done. A request your server sends after the erase is served: the erase empties the space; it does not bar the user. Stop sending for the user before you erase them. If the erase answers 5xx, what it did stays done and the user's space reads nothing; send it again to finish it, since until it answers 202 a request let in before it may still be kept. Their own keys are revoked by then, so send it with a key of your server.

What stays. For 30 days, Cloudflare's point-in-time history keeps two things from before the erase. One is your keys' records, with the user's ID and the names of their keys. The other is the space's log rows, with memory IDs, kinds and times. A memory ID is made from the memory's source ID with a key of the space's own, which the erase deletes, so that history cannot confirm a guess at a source ID. A memory written before its space had that key keeps an ID made with no key, and whoever holds that history can confirm a guess at its source ID. With the key Metaphor holds for your tenant, the same history also opens which memory IDs each forget, hide and restore named and when, the space's key changes, and its settings. None of these holds what a memory said. Only Cloudflare reaches that history, and whoever restores the object from it, which includes Metaphor by shipping code that does so; no code here restores a real space. The name of the user's space, a keyed hash of their ID, is kept for good, and so is one number in the space: how many erases your tenant had made when it was wiped, which holds nothing of the user. If you gave another key a name that holds the user's ID, the name stays: it is live data, not history, so revoke that key to remove it.`,
  security,
  request: {
    body: { required: true, content: { "application/json": { schema: EraseUser } } },
  },
  responses: {
    202: {
      description: "Nothing the user wrote can be read. The route's description says what stays.",
      content: { "application/json": { schema: Erasure } },
    },
    ...keyed,
    400: refused("The request is not valid."),
    403: refused("The API key does not allow this, or not for this user."),
    413: tooLarge(BODY_LIMITS.eraseUser),
    415: json,
  },
});

/** Every public route. The API implements each one and openapi.yaml documents them. */
export const routes = [
  healthRoute,
  createApiKeyRoute,
  listApiKeysRoute,
  revokeApiKeyRoute,
  writeMemoryRoute,
  recallRoute,
  forgetRoute,
  getForgetRoute,
  undoForgetRoute,
  listMemoriesRoute,
  getMemoryRoute,
];

/**
 * The routes of contract v0 that the API does not serve yet. A key works in one project, so
 * no route names one: a key made before projects works in its business's default project.
 */
export const draftRoutes = [
  listSpacesRoute,
  putSpaceRoute,
  deleteSpaceRoute,
  listGroupsRoute,
  putGroupRoute,
  deleteGroupRoute,
  eraseUserRoute,
];

/**
 * Builds the OpenAPI document from the routes, without running the API. openapi.yaml is
 * made from the served routes alone; the drafts are passed only to check they build.
 */
export function openApiDocument(
  list: readonly ReturnType<typeof createRoute>[] = routes,
): ReturnType<OpenAPIHono["getOpenAPI31Document"]> {
  const app = new OpenAPIHono();
  app.openAPIRegistry.registerComponent("securitySchemes", "apiKey", {
    type: "http",
    scheme: "bearer",
    description: "An API key, sent as `Authorization: Bearer <key>`.",
  });
  // ErrorCode is listed though no field refers to it: Error's `code` is an open string.
  app.openAPIRegistry.register("ErrorCode", ErrorCode);
  for (const route of list) app.openAPIRegistry.registerPath(route);
  return app.getOpenAPI31Document({
    openapi: "3.1.0",
    info: { title: "Metaphor API", version: "1" },
    servers: [{ url: "https://api.metaphorlabs.io" }],
  });
}
