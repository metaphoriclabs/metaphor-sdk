// Metaphor's MCP tools: remember, recall and forget, each one action on the person's own
// memory. These are the definitions an MCP server registers (the hosted server in
// apps/mcp, and later a local stdio server), and how each tool's answer reads to the model.
//
// Each tool's input is held to the same rules as the Metaphor API's own field
// (@metaphoriclabs/contract), and each answer has the API's shape, so the text here reads
// the API's answers.
//
// Each description ends with the person's rules for that tool (./rules.ts), and the rule on a
// space that is starting, since any of the three calls can be answered that way.
//
// A client the person bound to a project on the consent page gets BOUND_TOOLS: the same three,
// working in two spaces, the person's own and theirs in the project, which the business's owner
// can read. Remember says which one each memory is about, recall reads both and names each
// line's space, and forget takes the space to forget in. Every other client keeps TOOLS.
//
// A bound client also given its project's shared space gets TEAM_TOOLS: the same, with a third
// space, "team" (SHARED_SPACE_LABEL), which everyone in the project reads.

import {
  type Forget as ForgetAnswer,
  type Recall,
  RecallRequest,
  SHARED_SPACE_LABEL,
  WriteMemory,
  type WrittenMemory as WrittenAnswer,
  WrittenMemory,
} from "@metaphoriclabs/contract";
import { z } from "zod";
import {
  ABOUT_EXAMPLES,
  ABOUT_RULE,
  CHECK_RULE,
  DONT_REMEMBER_RULE,
  FORGET_RULE,
  RECALL_RULE,
  REMEMBER_RULE,
  STARTING_RULE,
  TEAM_ABOUT_EXAMPLES,
  TEAM_ABOUT_RULE,
} from "./rules.ts";

export * from "./rules.ts";

/** What the server tells a client the tools may do (MCP's ToolAnnotations). */
export interface ToolAnnotations {
  readonly title: string;
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

/** One tool, as a server registers it. */
export interface ToolDefinition<Shape extends z.ZodRawShape> {
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Shape;
  readonly annotations: ToolAnnotations;
}

/**
 * A remember call's idempotency key: a UUID in lowercase, as most tools write one. It is the
 * memory's source ID, and the contract asks that a source ID carry no content, since the hash
 * of it stays in the space's log after the memory is erased. A UUID can't hold the person's
 * words where free text could. api holds a key to the same rule (apps/api, REMEMBER_KEY).
 */
export const REMEMBER_KEY = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const remember = {
  title: "Remember",
  description: `Keep something to recall in later conversations. Answers with the memory's ID. ${REMEMBER_RULE} ${CHECK_RULE} ${DONT_REMEMBER_RULE} ${STARTING_RULE}`,
  inputSchema: {
    content: WriteMemory.shape.content,
    idempotency_key: z
      .string()
      .regex(REMEMBER_KEY)
      .optional()
      .describe(
        "A new UUID for this memory, in lowercase. Send the same one only to retry this call, such as after a timeout: the retry then finds the memory the first call made instead of keeping it twice. Without one, every call keeps a new memory. The key comes back as the memory's source.id when the API lists or reads it.",
      ),
  },
  annotations: {
    title: "Remember",
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
} satisfies ToolDefinition<z.ZodRawShape>;

const recall = {
  title: "Recall",
  description: `Find what is remembered that bears on a question, asked in plain words, such as \`what does the person prefer for code review?\`. Answers with lines of context, each with the IDs of the memories it came from. ${RECALL_RULE} ${STARTING_RULE}`,
  inputSchema: {
    question: RecallRequest.shape.question,
    budget: RecallRequest.shape.budget,
  },
  annotations: {
    title: "Recall",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
} satisfies ToolDefinition<z.ZodRawShape>;

const forget = {
  title: "Forget",
  description: `Forget memories by their IDs, as remember and recall give them. They leave recall at once. You can't undo it. The person can, until the time the answer gives, with their own API key that may forget: POST /v1/spaces/personal/forgets/{forget_id}/undo, with the forget's ID from the answer. After that, nothing of them can be read again. ${FORGET_RULE} ${STARTING_RULE}`,
  inputSchema: {
    memory_ids: z.array(WrittenMemory.shape.id).min(1).max(100),
  },
  annotations: {
    title: "Forget",
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: true,
    openWorldHint: false,
  },
} satisfies ToolDefinition<z.ZodRawShape>;

/** Every tool, by the name a client calls it. */
export const TOOLS = { remember, recall, forget } as const;

/** The spaces a bound client's memories are in, as recall and forget name them. */
const SPACES = ["personal", "project"] as const;

const boundRemember = {
  ...remember,
  description: `Keep something to recall in later conversations, in the person's own space or in the project's. Answers with the memory's ID. ${REMEMBER_RULE} ${ABOUT_RULE} ${CHECK_RULE} ${DONT_REMEMBER_RULE} ${STARTING_RULE}`,
  inputSchema: {
    ...remember.inputSchema,
    about: z
      .enum(["person", "project"])
      .describe(
        `What the memory is about. "person" keeps it in the person's own space, which only they read. "project" keeps it in the project's space, which the project's owner can read. When it isn't clear, choose "person". For example: ${ABOUT_EXAMPLES.map(({ content, about }) => `"${content}" is about "${about}"`).join("; ")}.`,
      ),
  },
} satisfies ToolDefinition<z.ZodRawShape>;

const boundRecall = {
  ...recall,
  description: `Find what is remembered that bears on a question, asked in plain words, such as \`what does the person prefer for code review?\`. Reads the person's own space and the project's. Answers with lines of context, each naming its space and the IDs of the memories it came from. ${RECALL_RULE} ${STARTING_RULE}`,
} satisfies ToolDefinition<z.ZodRawShape>;

const boundForget = {
  ...forget,
  description: `Forget memories by their IDs, as remember and recall give them, from one space. They leave recall at once. You can't undo it. The person can undo a forget in their own space, until the time the answer gives, with their own API key that may forget: POST /v1/spaces/personal/forgets/{forget_id}/undo, with the forget's ID from the answer. A forget in the project's space can't be undone. After that, nothing of them can be read again. ${FORGET_RULE} ${STARTING_RULE}`,
  inputSchema: {
    ...forget.inputSchema,
    from: z
      .enum(SPACES)
      .optional()
      .describe(
        'The space the memories are in, as recall names it. Without it, "personal". IDs from different spaces go in separate calls.',
      ),
  },
} satisfies ToolDefinition<z.ZodRawShape>;

/**
 * Every tool for a client the person bound to a project, by the name a client calls it. The
 * names are TOOLS' own, so resultOf reads either.
 */
export const BOUND_TOOLS = {
  remember: boundRemember,
  recall: boundRecall,
  forget: boundForget,
} as const;

/** The spaces a client given its project's shared space works in, as recall and forget name them. */
const TEAM_SPACES = ["personal", "project", SHARED_SPACE_LABEL] as const;

const teamRemember = {
  ...remember,
  description: `Keep something to recall in later conversations, in the person's own space, in the project's, or in the team's. Answers with the memory's ID. ${REMEMBER_RULE} ${TEAM_ABOUT_RULE} ${CHECK_RULE} ${DONT_REMEMBER_RULE} ${STARTING_RULE}`,
  inputSchema: {
    ...remember.inputSchema,
    about: z
      .enum(["person", "project", SHARED_SPACE_LABEL])
      .describe(
        `What the memory is about. "person" keeps it in the person's own space, which only they read. "project" keeps it in the person's own space in the project, which only they read. "team" keeps it in the project's shared space, which everyone in the project reads. When it isn't clear, choose "person". For example: ${TEAM_ABOUT_EXAMPLES.map(({ content, about }) => `"${content}" is about "${about}"`).join("; ")}.`,
      ),
  },
} satisfies ToolDefinition<z.ZodRawShape>;

const teamRecall = {
  ...recall,
  description: `Find what is remembered that bears on a question, asked in plain words, such as \`what does the person prefer for code review?\`. Reads the person's own space, the project's and the team's. Answers with lines of context, each naming its space and the IDs of the memories it came from. ${RECALL_RULE} ${STARTING_RULE}`,
} satisfies ToolDefinition<z.ZodRawShape>;

const teamForget = {
  ...forget,
  description: `Forget memories by their IDs, as remember and recall give them, from one space. They leave recall at once. You can't undo it. The person can undo a forget in their own space, until the time the answer gives, with their own API key that may forget: POST /v1/spaces/personal/forgets/{forget_id}/undo, with the forget's ID from the answer. A forget in the project's or the team's space can't be undone. In the team's space, only memories the person kept are forgotten. After that, nothing of them can be read again. ${FORGET_RULE} ${STARTING_RULE}`,
  inputSchema: {
    ...forget.inputSchema,
    from: z
      .enum(TEAM_SPACES)
      .optional()
      .describe(
        'The space the memories are in, as recall names it. Without it, "personal". IDs from different spaces go in separate calls.',
      ),
  },
} satisfies ToolDefinition<z.ZodRawShape>;

/**
 * Every tool for a client given its project's shared space, by the name a client calls it. The
 * names are TOOLS' own, so resultOf reads any of them.
 */
export const TEAM_TOOLS = {
  remember: teamRemember,
  recall: teamRecall,
  forget: teamForget,
} as const;

export type ToolName = keyof typeof TOOLS;

/** A tool's answer as the model reads it, and the API's own answer beside it. */
export interface ToolResult {
  readonly text: string;
  readonly isError: boolean;
}

/** A JSON object's own field, or undefined when `value` is not an object or lacks it. */
function fieldOf(value: unknown, name: string): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return Object.hasOwn(value, name) ? Reflect.get(value, name) : undefined;
}

/** The API's error body, `{ error: { code, message } }`, as one line. */
function errorText(body: unknown): string {
  const error = fieldOf(body, "error");
  const code = fieldOf(error, "code");
  const message = fieldOf(error, "message");
  if (typeof code === "string" && typeof message === "string") return `${message} (${code}).`;
  return "Something went wrong. Try again.";
}

const parsed = <T>(schema: z.ZodType<T>, body: unknown): T | undefined => {
  const read = schema.safeParse(body);
  return read.success ? read.data : undefined;
};

const WrittenBody: z.ZodType<Pick<WrittenAnswer, "id">> = z.object({ id: z.string() });
/** A recall's line, and for a client bound to a project, the space it came from. */
type RecalledLine = Recall["items"][number] & { from?: (typeof TEAM_SPACES)[number] | undefined };
const RecallBody: z.ZodType<{ items: RecalledLine[] }> = z.object({
  items: z.array(
    z.object({
      text: z.string(),
      heading: z.string().nullable(),
      occurred_at: z.string().nullable(),
      memory_ids: z.array(z.string()),
      // The line's space, for a client bound to a project. Others get none. Only a client given
      // TEAM_TOOLS is sent a line from the team's: api sends none where the MCP server did not
      // say it serves them, as one from before TEAM_TOOLS reads no such line.
      from: z.enum(TEAM_SPACES).optional(),
      // Read but not shown: the lines already come in the order to read them. An API from
      // before relevance sends none.
      relevance: z.number().min(0).max(1).nullable().default(null),
    }),
  ),
});
const ForgetBody: z.ZodType<Pick<ForgetAnswer, "id" | "undo_until">> = z.object({
  id: z.string(),
  undo_until: z.string().nullable(),
});

/**
 * How `tool`'s answer reads to the model: the API's `status` and JSON `body` for that action.
 * A body that isn't the action's shape reads as a failure, never as success.
 */
export function resultOf(tool: ToolName, status: number, body: unknown): ToolResult {
  if (status >= 400) return { text: errorText(body), isError: true };
  const failed: ToolResult = { text: "Something went wrong. Try again.", isError: true };
  switch (tool) {
    case "remember": {
      const written = parsed(WrittenBody, body);
      return written === undefined
        ? failed
        : { text: `Remembered, as ${written.id}.`, isError: false };
    }
    case "recall": {
      const recalled = parsed(RecallBody, body);
      if (recalled === undefined) return failed;
      if (recalled.items.length === 0) {
        return { text: "Nothing remembered bears on that.", isError: false };
      }
      const lines = recalled.items.map((item) => {
        const when = item.occurred_at === null ? "" : ` (${item.occurred_at})`;
        const heading = item.heading === null ? "" : `${item.heading}: `;
        const ids = item.memory_ids.join(", ");
        const from =
          item.from !== undefined
            ? ` [from ${item.from}${ids === "" ? "" : `: ${ids}`}]`
            : ids === ""
              ? ""
              : ` [from ${ids}]`;
        return `- ${heading}${item.text}${when}${from}`;
      });
      return { text: lines.join("\n"), isError: false };
    }
    case "forget": {
      const forgot = parsed(ForgetBody, body);
      if (forgot === undefined) return failed;
      const until =
        forgot.undo_until === null ? "" : ` It can be undone until ${forgot.undo_until}.`;
      return { text: `Forgotten, as ${forgot.id}.${until}`, isError: false };
    }
  }
}
