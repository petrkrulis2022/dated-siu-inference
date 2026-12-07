/**
 * The chat assistant's digest, read by the console's own function (worker/index.ts) straight from
 * the chat's database (D1 "touchstone-chat", bound to the console's PRODUCTION deployment only),
 * behind the console's Cloudflare Access login. Until 2026-11-30 the chat Worker served this at a
 * public GET /digest with no login; that route is gone (owner's decision).
 *
 * Aggregates only. Transcripts are on the Chats tab (./chats.ts, GET /api/chats, since 2026-12-02)
 * and in the local viewer (packages/chat-server/cli/transcripts.ts). Every statement is a constant:
 * nothing in a request reaches the database; "today" is computed by SQLite itself.
 */

const TODAY_START = "strftime('%Y-%m-%dT00:00:00.000Z', 'now')";

export const CHAT_DIGEST_SQL = "SELECT * FROM weekly_digests ORDER BY week_start DESC LIMIT 1";
/** Our own internal test chats (chat-server migration 0003) are left out of every figure here (owner's rule, 2026-12-03). */
const VISITOR = "internal = 0";
const VISITOR_SESSIONS = "session_id IN (SELECT session_id FROM conversations WHERE internal = 0)";
/** The closing question is the website widget's alone (2026-12-07); the agent answers from before then are counted apart. */
const WIDGET = "channel = 'widget'";
const AGENTS = "channel IN ('mcp', 'rest')";
/** Agents the payment server's 402 list names as monitors (chat-server agent-ask.ts MONITOR_VISITOR). */
const NOT_MONITOR = "visitor_type != 'agent-monitor'";
const WEEK_AGO = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')";

export const CHAT_TODAY_SQL =
  `SELECT (SELECT COUNT(*) FROM conversations WHERE ${VISITOR} AND last_message_at >= ${TODAY_START}) AS conversations, ` +
  `(SELECT COUNT(*) FROM messages WHERE ${VISITOR_SESSIONS} AND created_at >= ${TODAY_START}) AS messages, ` +
  `(SELECT COUNT(*) FROM conversations WHERE ${VISITOR} AND ${WIDGET} AND closing_asked_at IS NOT NULL) AS closing_asked, ` +
  `(SELECT COALESCE(SUM(closing_answered), 0) FROM conversations WHERE ${VISITOR} AND ${WIDGET}) AS closing_answered, ` +
  `(SELECT COUNT(*) FROM conversations WHERE ${VISITOR} AND ${AGENTS} AND closing_asked_at IS NOT NULL) AS agent_closing_asked, ` +
  `(SELECT COALESCE(SUM(closing_answered), 0) FROM conversations WHERE ${VISITOR} AND ${AGENTS}) AS agent_closing_answered`;
/** Each reply's cost with its channel, so the website's and the agents' shares of the day's ceiling show apart. */
export const CHAT_COSTS_TODAY_SQL =
  `SELECT m.cost_usd AS cost_usd, c.channel AS channel FROM messages m JOIN conversations c ON c.session_id = m.session_id ` +
  `WHERE c.internal = 0 AND m.cost_usd IS NOT NULL AND m.created_at >= ${TODAY_START}`;
/**
 * Quotes offered in the last 7 days, and what is known after (2026-12-07). Only an MCP conversation
 * can be followed to a payment (the payment server sets paid_call_followed when the same MCP session
 * pays), so only there is "no paid call followed" a decline. For website and REST conversations,
 * whether they paid cannot be measured.
 */
export const CHAT_QUOTES_SQL =
  `SELECT (SELECT COUNT(*) FROM conversations WHERE ${VISITOR} AND channel = 'mcp' AND ${NOT_MONITOR} AND quote_offered = 1 AND paid_call_followed = 0 AND last_message_at >= ${WEEK_AGO}) AS mcp_declined, ` +
  `(SELECT COUNT(*) FROM conversations WHERE ${VISITOR} AND channel = 'mcp' AND ${NOT_MONITOR} AND quote_offered = 1 AND paid_call_followed = 1 AND last_message_at >= ${WEEK_AGO}) AS mcp_paid, ` +
  `(SELECT COUNT(*) FROM conversations WHERE ${VISITOR} AND channel IN ('widget', 'rest') AND ${NOT_MONITOR} AND quote_offered = 1 AND last_message_at >= ${WEEK_AGO}) AS unmeasured`;
/**
 * Agents' questions per day (2026-12-07): outside questions and distinct conversations, with known
 * monitors counted apart and left out; MCP conversations whose session went on to make a paid call.
 * Unidentified bots are still counted as outside agents.
 */
export const CHAT_AGENT_DAYS_SQL =
  "SELECT substr(m.created_at, 1, 10) AS day, " +
  `COUNT(CASE WHEN c.${NOT_MONITOR} THEN 1 END) AS questions, ` +
  `COUNT(DISTINCT CASE WHEN c.${NOT_MONITOR} THEN m.session_id END) AS conversations, ` +
  "COUNT(CASE WHEN c.visitor_type = 'agent-monitor' THEN 1 END) AS monitor_questions, " +
  `COUNT(DISTINCT CASE WHEN c.${NOT_MONITOR} AND c.channel = 'mcp' AND c.paid_call_followed = 1 THEN m.session_id END) AS asked_then_paid ` +
  "FROM messages m JOIN conversations c ON c.session_id = m.session_id " +
  "WHERE m.role = 'user' AND c.internal = 0 AND c.channel IN ('mcp', 'rest') " +
  "GROUP BY day ORDER BY day DESC LIMIT 30";

export const CHAT_DIGEST_STATEMENTS = [
  CHAT_DIGEST_SQL,
  CHAT_TODAY_SQL,
  CHAT_COSTS_TODAY_SQL,
  CHAT_QUOTES_SQL,
  CHAT_AGENT_DAYS_SQL,
] as const;

export interface AgentQuestionDay {
  day: string;
  /** Outside agents' questions: internal ones and known monitors left out; unidentified bots still in. */
  questions: number;
  conversations: number;
  /** Questions from agents the 402 list names as monitors, left out of the two figures above. */
  monitor_questions: number;
  /** MCP conversations active that day whose session went on to make a paid call. */
  asked_then_paid: number;
}

export interface ChatDigestReport {
  latest_weekly_digest: {
    week_start: string;
    common_questions: string[];
    unmet_asks: string[];
    declined_paid_calls: number;
    unanswered_conversations: number;
    closing_asked: number;
    closing_answered: number;
    generated_at: string;
  } | null;
  today: {
    conversations: number;
    messages: number;
    spent_usd: string;
    /** The website widget's share, against its own ceiling (CHAT_DAILY_CEILING_USD). */
    spent_widget_usd: string;
    /** Agents' questions, against theirs (CHAT_AGENT_DAILY_CEILING_USD). */
    spent_agents_usd: string;
  };
  /** The closing question across every website conversation kept (90 days). */
  closing: { asked: number; answered: number };
  /** Agents were asked it until 2026-12-07; their answers are counted here, never with visitors'. */
  closing_agents: { asked: number; answered: number };
  /** Quotes offered in the last 7 days (CHAT_QUOTES_SQL). */
  quotes_7d: { mcp_declined: number; mcp_paid: number; unmeasured: number };
  /** Agents' questions per day, newest first (CHAT_AGENT_DAYS_SQL). */
  agent_questions: AgentQuestionDay[];
}

const SCALE = 12;

/** Exact sum of decimal strings (each reply's cost, written by the chat Worker): no floats in money
 * maths. A value that is not a plain decimal is skipped rather than guessed. */
export function sumUsd(values: readonly string[]): string {
  let total = 0n;
  for (const v of values) {
    const m = /^(\d+)(?:\.(\d{1,12}))?$/.exec(v);
    if (!m) continue;
    total +=
      BigInt(m[1] as string) * 10n ** BigInt(SCALE) + BigInt((m[2] ?? "").padEnd(SCALE, "0"));
  }
  const whole = total / 10n ** BigInt(SCALE);
  const frac = (total % 10n ** BigInt(SCALE)).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

const list = (json: unknown): string[] => {
  try {
    const parsed: unknown = JSON.parse(String(json));
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};
const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0) || 0);

export function summariseChatDigest(
  digestRows: readonly Record<string, unknown>[],
  todayRows: readonly Record<string, unknown>[],
  costRows: readonly { cost_usd: string; channel?: string }[],
  quoteRows: readonly Record<string, unknown>[] = [],
  agentDayRows: readonly Record<string, unknown>[] = [],
): ChatDigestReport {
  const d = digestRows[0];
  const t = todayRows[0] ?? {};
  const q = quoteRows[0] ?? {};
  const isWidget = (r: { channel?: string }) => r.channel === undefined || r.channel === "widget";
  return {
    latest_weekly_digest: d
      ? {
          week_start: String(d.week_start),
          common_questions: list(d.common_questions),
          unmet_asks: list(d.unmet_asks),
          declined_paid_calls: num(d.declined_paid_calls),
          unanswered_conversations: num(d.unanswered_conversations),
          closing_asked: num(d.closing_asked),
          closing_answered: num(d.closing_answered),
          generated_at: String(d.generated_at),
        }
      : null,
    today: {
      conversations: num(t.conversations),
      messages: num(t.messages),
      spent_usd: sumUsd(costRows.map((r) => r.cost_usd)),
      spent_widget_usd: sumUsd(costRows.filter(isWidget).map((r) => r.cost_usd)),
      spent_agents_usd: sumUsd(costRows.filter((r) => !isWidget(r)).map((r) => r.cost_usd)),
    },
    closing: { asked: num(t.closing_asked), answered: num(t.closing_answered) },
    closing_agents: { asked: num(t.agent_closing_asked), answered: num(t.agent_closing_answered) },
    quotes_7d: { mcp_declined: num(q.mcp_declined), mcp_paid: num(q.mcp_paid), unmeasured: num(q.unmeasured) },
    agent_questions: agentDayRows.map((r) => ({
      day: String(r.day ?? ""),
      questions: num(r.questions),
      conversations: num(r.conversations),
      monitor_questions: num(r.monitor_questions),
      asked_then_paid: num(r.asked_then_paid),
    })),
  };
}
