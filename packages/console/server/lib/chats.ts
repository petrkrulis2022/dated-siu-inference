/**
 * The Chats tab (owner's request, 2026-12-02): the chat assistant's conversations, transcripts included, and the funnel of MCP calls by listing,
 * read by the console's own function (worker/index.ts, GET /api/chats) behind the console's Cloudflare Access login. Both databases are bound to the
 * PRODUCTION deployment only.
 *
 * Every statement is a constant: nothing in a request reaches a database. So there is no "one conversation by id" route; the latest conversations
 * come back with all their messages in one answer (the chat keeps 90 days, and the messages were stripped of emails and key-shaped strings before
 * they were ever stored, packages/chat-server/src/pii.ts).
 */

/** How many conversations the tab shows, newest first. */
export const CHATS_LIMIT = 100;
/** How many days of MCP calls the funnel covers. */
export const FUNNEL_DAYS = 30;

export const CHATS_CONVERSATIONS_SQL =
  "SELECT session_id, visitor_type, started_at, last_message_at, message_count, quote_offered, paid_call_followed, " +
  "closing_asked_at, closing_answered, errors, ended_without_answer, internal, internal_reason, channel " +
  `FROM conversations ORDER BY started_at DESC LIMIT ${CHATS_LIMIT}`;

export const CHATS_MESSAGES_SQL =
  "SELECT session_id, role, content, created_at, kind, cost_usd FROM messages " +
  `WHERE session_id IN (SELECT session_id FROM conversations ORDER BY started_at DESC LIMIT ${CHATS_LIMIT}) ORDER BY id`;

export const CALLS_FUNNEL_SQL =
  "SELECT via, tool, kind, SUM(calls) AS calls FROM calls_daily " +
  `WHERE day >= date('now', '-${FUNNEL_DAYS} day') GROUP BY via, tool, kind`;

export interface ChatMessage {
  role: string;
  content: string;
  created_at: string;
  kind: string;
  cost_usd: string | null;
}

export interface ChatConversation {
  session_id: string;
  visitor_type: string;
  started_at: string;
  last_message_at: string;
  message_count: number;
  quote_offered: boolean;
  paid_call_followed: boolean;
  closing_asked: boolean;
  closing_answered: boolean;
  /** The visitor's answer to the closing question, when there is one. */
  closing_answer: string | null;
  errors: number;
  ended_without_answer: boolean;
  /** Model cost of the assistant's replies, an exact decimal string. */
  cost_usd: string;
  /** One of our own tests: hidden by default and left out of every count (owner's rule, 2026-12-03). */
  internal: boolean;
  /** Why it is internal: what marked it automatically, or the dated record a hand label rests on. */
  internal_reason: string | null;
  /** Where it came from (2026-12-06): "widget" (the websites), "mcp" (the ask_touchstone tool) or "rest" (POST /v1/ask). */
  channel: string;
  messages: ChatMessage[];
}

export interface ChatsReport {
  limit: number;
  /** Every figure counts visitors only: our own internal test chats are left out, and counted apart in `internal`. */
  totals: { conversations: number; agent: number; human: number; unknown: number; quote_offered: number; closing_answered: number; internal: number };
  conversations: ChatConversation[];
}

export interface FunnelRow {
  via: string;
  free: number;
  challenge: number;
  paid: number;
}

export interface FunnelReport {
  days: number;
  /** Per listing (?via=), busiest first. */
  by_via: FunnelRow[];
  totals: { free: number; challenge: number; paid: number };
  /** Calls to tool names no client should send (a registry's verification probes, "__..."), kept out of the rows above. */
  probes: number;
}

const SCALE = 12;

/** Exact sum of decimal strings: no floats in money maths. A value that is not a plain decimal is skipped rather than guessed. */
export function sumDecimals(values: readonly (string | null)[]): string {
  let total = 0n;
  for (const v of values) {
    const m = /^(\d+)(?:\.(\d{1,12}))?$/.exec(v ?? "");
    if (!m) continue;
    total += BigInt(m[1] as string) * 10n ** BigInt(SCALE) + BigInt((m[2] ?? "").padEnd(SCALE, "0"));
  }
  const whole = total / 10n ** BigInt(SCALE);
  const frac = (total % 10n ** BigInt(SCALE)).toString().padStart(SCALE, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole.toString();
}

const num = (v: unknown): number => (typeof v === "number" ? v : Number(v ?? 0) || 0);
const str = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

export function summariseChats(
  conversationRows: readonly Record<string, unknown>[],
  messageRows: readonly Record<string, unknown>[],
): ChatsReport {
  const bySession = new Map<string, ChatMessage[]>();
  for (const m of messageRows) {
    const id = str(m.session_id);
    const list = bySession.get(id) ?? [];
    list.push({
      role: str(m.role),
      content: str(m.content),
      created_at: str(m.created_at),
      kind: str(m.kind) || "message",
      cost_usd: m.cost_usd === null || m.cost_usd === undefined ? null : String(m.cost_usd),
    });
    bySession.set(id, list);
  }

  const conversations = conversationRows.map((c): ChatConversation => {
    const messages = bySession.get(str(c.session_id)) ?? [];
    const answer = [...messages].reverse().find((m) => m.kind === "closing_answer");
    return {
      session_id: str(c.session_id),
      visitor_type: str(c.visitor_type) || "unknown",
      started_at: str(c.started_at),
      last_message_at: str(c.last_message_at),
      message_count: num(c.message_count),
      quote_offered: num(c.quote_offered) > 0,
      paid_call_followed: num(c.paid_call_followed) > 0,
      closing_asked: Boolean(c.closing_asked_at),
      closing_answered: num(c.closing_answered) > 0,
      closing_answer: answer ? answer.content : null,
      errors: num(c.errors),
      ended_without_answer: num(c.ended_without_answer) > 0,
      cost_usd: sumDecimals(messages.map((m) => m.cost_usd)),
      internal: num(c.internal) > 0,
      internal_reason: c.internal_reason === null || c.internal_reason === undefined ? null : String(c.internal_reason),
      channel: str(c.channel) || "widget",
      messages,
    };
  });

  const visitors = conversations.filter((c) => !c.internal);
  const count = (type: string) => visitors.filter((c) => c.visitor_type === type).length;
  return {
    limit: CHATS_LIMIT,
    totals: {
      conversations: visitors.length,
      agent: count("agent"),
      human: count("human"),
      unknown: visitors.length - count("agent") - count("human"),
      quote_offered: visitors.filter((c) => c.quote_offered).length,
      closing_answered: visitors.filter((c) => c.closing_answered).length,
      internal: conversations.length - visitors.length,
    },
    conversations,
  };
}

export function summariseFunnel(rows: readonly Record<string, unknown>[]): FunnelReport {
  const byVia = new Map<string, FunnelRow>();
  const totals = { free: 0, challenge: 0, paid: 0 };
  let probes = 0;
  for (const r of rows) {
    const calls = num(r.calls);
    if (str(r.tool).startsWith("__")) {
      probes += calls;
      continue;
    }
    const kind = str(r.kind);
    if (kind !== "free" && kind !== "challenge" && kind !== "paid") continue;
    // No ?via= tag reads "untagged", not "direct": it does not mean people came to us directly (owner, 2026-12-03).
    const tag = str(r.via);
    const via = tag === "" || tag === "direct" ? "untagged" : tag;
    const row = byVia.get(via) ?? { via, free: 0, challenge: 0, paid: 0 };
    row[kind] += calls;
    totals[kind] += calls;
    byVia.set(via, row);
  }
  const by_via = [...byVia.values()].sort(
    (a, b) => b.free + b.challenge + b.paid - (a.free + a.challenge + a.paid) || a.via.localeCompare(b.via),
  );
  return { days: FUNNEL_DAYS, by_via, totals, probes };
}
