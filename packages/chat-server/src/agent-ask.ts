import { isValidSessionId } from "./session-id.js";

/**
 * Questions from AI agents (owner's go, 2026-12-06, "Option B"): the payment server's free
 * `ask_touchstone` MCP tool and its free `POST /v1/ask` route forward an agent's question here, over
 * a private service binding to this Worker's `AgentAsk` entrypoint (./workers/index.ts). That
 * entrypoint has no URL: the only way in is through the payment server, which is why the agent's
 * User-Agent and IP it forwards can be trusted. The same assistant answers, under the same caps as
 * the website chat (20 messages and $0.05 a conversation), with its own daily spending ceiling
 * (CHAT_AGENT_DAILY_CEILING_USD, split from the website's on 2026-12-07 so agents cannot use up the
 * website chat's budget), plus a daily limit per address (./rate-limit.ts). The conversation is
 * stored like a website chat, as an agent chat with its channel, and kept for the same 90 days.
 */

/** Where a conversation came from: the website widget, the free MCP tool, or the free REST route. */
export type Channel = "widget" | "mcp" | "rest";

export const AGENT_QUESTION_MIN_LENGTH = 3;
export const AGENT_QUESTION_MAX_LENGTH = 2000;
/** The payment server's catalog of its own tools; capped so a fault there cannot inflate every turn's cost. */
export const AGENT_CATALOG_MAX_LENGTH = 6000;

/** What the payment server sends. */
export interface AgentAskRequest {
  question: string;
  /** Continues an earlier conversation: the session_id an earlier answer returned. */
  session_id?: string;
  channel: "mcp" | "rest";
  /** The agent's own User-Agent, as it reached the payment server. */
  user_agent?: string;
  /** The agent's IP as Cloudflare saw it at the payment server: hashed here for the limits, never stored. */
  client_ip?: string;
  /** The agent's request carried `X-Touchstone-Internal: 1` (our own tests, ./internal.ts). */
  internal_header?: boolean;
  /**
   * "monitor" when the payment server's 402 list names this User-Agent as a monitor, probe or crawler
   * (it names itself as one, or links a published bot page). Stored as the visitor label so the
   * console can leave known monitors out; unidentified bots still count.
   */
  agent_class?: "monitor";
  /** The payment server's facts about its tools, prices and payment routes, for the assistant's brief. */
  catalog: string;
}

export interface AgentAskResponse {
  /** answered: the assistant replied. limited: a cap was reached. unavailable: the model could not answer. invalid: a bad request. */
  status: "answered" | "limited" | "unavailable" | "invalid";
  answer: string;
  /** Pass it back as session_id to continue the conversation. Absent only for an invalid request. */
  session_id?: string;
}

export const AGENT_SESSION_FULL =
  "This conversation has reached its limit of 20 messages. Start a new one by asking again without session_id.";

export const AGENT_DAILY_LIMIT_REACHED =
  "This address has reached today's limit of questions. Please try again tomorrow (UTC).";

/** The visitor label an agent's conversation is stored with (conversations.visitor_type). */
export const AGENT_VISITOR = "agent";
export const MONITOR_VISITOR = "agent-monitor";

export function visitorTypeForAgent(req: Pick<AgentAskRequest, "agent_class">): string {
  return req.agent_class === "monitor" ? MONITOR_VISITOR : AGENT_VISITOR;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const optionalString = (v: unknown, max: number): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, max) : undefined;

/** The request checked and trimmed, or the reason it is refused (said back to the agent). */
export function normaliseAgentAsk(
  raw: unknown,
): { ok: true; value: AgentAskRequest } | { ok: false; error: string } {
  if (!isRecord(raw)) return { ok: false, error: "The request must be an object." };
  const question = typeof raw.question === "string" ? raw.question.trim() : "";
  if (question.length < AGENT_QUESTION_MIN_LENGTH) {
    return {
      ok: false,
      error: `question must be text of at least ${AGENT_QUESTION_MIN_LENGTH} characters.`,
    };
  }
  if (raw.session_id !== undefined && raw.session_id !== null && !isValidSessionId(raw.session_id)) {
    return {
      ok: false,
      error: "session_id must be the session_id an earlier answer returned (a UUID), or left out to start a new conversation.",
    };
  }
  if (raw.channel !== "mcp" && raw.channel !== "rest") {
    return { ok: false, error: "channel must be mcp or rest." };
  }
  const catalog = typeof raw.catalog === "string" ? raw.catalog.slice(0, AGENT_CATALOG_MAX_LENGTH) : "";
  if (catalog.trim() === "") return { ok: false, error: "catalog is missing." };
  const value: AgentAskRequest = {
    question: question.slice(0, AGENT_QUESTION_MAX_LENGTH),
    channel: raw.channel,
    catalog,
    internal_header: raw.internal_header === true,
  };
  if (typeof raw.session_id === "string") value.session_id = raw.session_id;
  const userAgent = optionalString(raw.user_agent, 200);
  if (userAgent) value.user_agent = userAgent;
  const clientIp = optionalString(raw.client_ip, 64);
  if (clientIp) value.client_ip = clientIp;
  if (raw.agent_class === "monitor") value.agent_class = "monitor";
  return { ok: true, value };
}
