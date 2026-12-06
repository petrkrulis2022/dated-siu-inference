import { z } from "zod";

/**
 * `ask_touchstone`, the free tool that forwards an AI agent's question or feedback to the Touchstone
 * Assay assistant (owner's go, 2026-12-06, "Option B": agents as the likely buyers, and the only way
 * to hear from them). It is free because it is not in the price table: the paywall passes every
 * unpriced tool through (../paywall.ts), as it does get_index. The answer comes from the chat
 * server's assistant, reached over a private service binding (../workers/ask.ts); this file holds
 * only what both transports share: the input, the description, and the answer's shape.
 */
export const ASK_TOOL = "ask_touchstone";

/** The chat server's session ids are UUID-shaped (packages/chat-server/src/session-id.ts). */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ASK_INPUT_SHAPE = {
  question: z
    .string()
    .trim()
    .min(3)
    .max(2000)
    .describe("Your question or feedback, in plain words."),
  session_id: z
    .string()
    .regex(SESSION_ID)
    .optional()
    .describe("The session_id an earlier answer returned, to continue that conversation."),
};

const ASK_INPUT = z.object(ASK_INPUT_SHAPE);

export const ASK_DESCRIPTION =
  "Free. Ask the Touchstone Assay assistant about Dated SIU and these tools: which tool fits a task, its " +
  "parameters and price, how to pay with x402, or what went wrong with a call. Feedback and requests for " +
  "data the tools do not have go here too: every message is kept for 90 days and read by the Touchstone " +
  "Assay team. Returns an answer and a session_id; pass the session_id back to continue the conversation.";

export const ASK_INVALID =
  "ask_touchstone needs question, text of 3 to 2000 characters; session_id, if given, is the session_id an earlier answer returned.";

export interface AskInput {
  question: string;
  session_id?: string;
}

export interface AskAnswer {
  /** answered: the assistant replied. limited: a cap was reached. unavailable: it could not answer now. invalid: a bad request. */
  status: "answered" | "limited" | "unavailable" | "invalid";
  answer: string;
  /** Pass it back as session_id to continue the conversation. */
  session_id?: string;
}

/** Both transports call this: the question, and the caller's request headers by lower-case name. */
export type AskFn = (input: AskInput, headers: Record<string, string | undefined>) => Promise<AskAnswer>;

/** The input checked and trimmed, or undefined. */
export function parseAskInput(args: unknown): AskInput | undefined {
  const parsed = ASK_INPUT.safeParse(args);
  if (!parsed.success) return undefined;
  return parsed.data.session_id === undefined
    ? { question: parsed.data.question }
    : { question: parsed.data.question, session_id: parsed.data.session_id };
}

/** Header names lower-cased and multi-valued headers reduced to their first value. */
export function flattenHeaders(
  headers: Record<string, string | string[] | undefined> | undefined,
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    out[name.toLowerCase()] = Array.isArray(value) ? value[0] : value;
  }
  return out;
}

/** The pointer the REST 402 and error replies carry (../workers/rest.ts). */
export function askHelp(origin: string): { ask: string; mcp_tool: string } {
  return {
    ask: `Questions or feedback: POST ${origin}/v1/ask with {"question": "..."} (free; read by the Touchstone Assay team).`,
    mcp_tool: ASK_TOOL,
  };
}
