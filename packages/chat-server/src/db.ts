import type { Channel } from "./agent-ask.js";
/**
 * D1 query helpers — the analysis layer's storage, designed in from the schema up (see
 * migrations/0001_init.sql). Every write here happens only after a message's content has already
 * had stripSensitive applied by the caller (workers/index.ts) for the visitor's own text; this
 * file has no PII-handling logic of its own, only SQL.
 */

export interface ConversationRow {
  session_id: string;
  visitor_type: string;
  ip_hash: string | null;
  started_at: string;
  last_message_at: string;
  message_count: number;
  quote_offered: number;
  paid_call_followed: number;
  ended_without_answer: number;
  // migrations/0002_closing_question_errors_costs.sql
  closing_asked_at: string | null;
  closing_answered: number;
  errors: number;
}

/** 'closing_answer': the visitor's reply to the closing question; 'error': the friendly reply sent when the model could not answer. */
export type MessageKind = "message" | "closing_answer" | "error";

export interface MessageRow {
  role: "user" | "assistant";
  content: string;
  created_at: string;
}

export async function getConversation(db: D1Database, sessionId: string): Promise<ConversationRow | null> {
  const row = await db
    .prepare("SELECT * FROM conversations WHERE session_id = ?")
    .bind(sessionId)
    .first<ConversationRow>();
  return row ?? null;
}

/** Creates the conversation row on a session's first message; otherwise a no-op — the message
 * count and last_message_at are advanced separately by touchConversation, after the reply. No IP
 * hash is stored with the conversation (2026-12-07): ip_hash stays NULL; the keyed hash lives only in
 * the rate-limit counters (./rate-limit.ts), which expire within about a day. */
export async function ensureConversation(
  db: D1Database,
  sessionId: string,
  visitorType: string,
  nowIso: string,
  /** Why this is one of our own tests (./internal.ts), or null for a visitor. Internal chats are kept, hidden, uncounted and never deleted. */
  internalReason: string | null = null,
  /** Where it came from (./agent-ask.ts): the website widget, the ask_touchstone MCP tool, or POST /v1/ask. */
  channel: Channel = "widget",
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO conversations (session_id, visitor_type, ip_hash, started_at, last_message_at, message_count, quote_offered, paid_call_followed, ended_without_answer, internal, internal_reason, channel)
       VALUES (?, ?, NULL, ?, ?, 0, 0, 0, 0, ?, ?, ?)
       ON CONFLICT(session_id) DO NOTHING`,
    )
    .bind(sessionId, visitorType, nowIso, nowIso, internalReason ? 1 : 0, internalReason, channel)
    .run();
}

export async function recordMessage(
  db: D1Database,
  sessionId: string,
  role: "user" | "assistant",
  content: string,
  nowIso: string,
  opts: { kind?: MessageKind; costUsd?: string } = {},
): Promise<void> {
  await db
    .prepare("INSERT INTO messages (session_id, role, content, created_at, kind, cost_usd) VALUES (?, ?, ?, ?, ?, ?)")
    .bind(sessionId, role, content, nowIso, opts.kind ?? "message", opts.costUsd ?? null)
    .run();
}

/** After a reply: advances the count and time, and records what this turn did. The closing
 * question's time is only ever set once (COALESCE keeps the first). */
export async function touchConversation(
  db: D1Database,
  sessionId: string,
  opts: { lastMessageAt: string; quoteOffered?: boolean; closingAskedAt?: string; error?: boolean },
): Promise<void> {
  await db
    .prepare(
      `UPDATE conversations
       SET last_message_at = ?, message_count = message_count + 1,
           quote_offered = MAX(quote_offered, ?),
           closing_asked_at = COALESCE(closing_asked_at, ?),
           errors = errors + ?
       WHERE session_id = ?`,
    )
    .bind(opts.lastMessageAt, opts.quoteOffered ? 1 : 0, opts.closingAskedAt ?? null, opts.error ? 1 : 0, sessionId)
    .run();
}

export async function markClosingAnswered(db: D1Database, sessionId: string): Promise<void> {
  await db.prepare("UPDATE conversations SET closing_answered = 1 WHERE session_id = ?").bind(sessionId).run();
}

/** Visitor messages in a conversation so far (the closing question is asked with the reply to the second). */
export async function countVisitorMessages(db: D1Database, sessionId: string): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ? AND role = 'user'")
    .bind(sessionId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** The closing question in a week, website widget only: how often it was asked, and answered.
 * Agents are no longer asked (2026-12-07); the few agent answers before that are counted apart, in
 * the console, never mixed with visitors'. */
export const CLOSING_IN_WEEK_SQL =
  "SELECT COUNT(*) AS asked, COALESCE(SUM(closing_answered), 0) AS answered FROM conversations " +
  "WHERE internal = 0 AND channel = 'widget' AND closing_asked_at >= ? AND closing_asked_at < ?";

export async function countClosingInWeek(
  db: D1Database,
  weekStartIso: string,
  weekEndIso: string,
): Promise<{ asked: number; answered: number }> {
  const row = await db
    .prepare(CLOSING_IN_WEEK_SQL)
    .bind(weekStartIso, weekEndIso)
    .first<{ asked: number; answered: number }>();
  return { asked: row?.asked ?? 0, answered: row?.answered ?? 0 };
}

/** Chronological order (oldest first) — the shape the Anthropic Messages API expects. */
export async function getRecentMessages(db: D1Database, sessionId: string, limit: number): Promise<MessageRow[]> {
  const { results } = await db
    .prepare("SELECT role, content, created_at FROM messages WHERE session_id = ? ORDER BY id DESC LIMIT ?")
    .bind(sessionId, limit)
    .all<MessageRow>();
  return results.reverse();
}

// The digest is read by the console (packages/console/worker, behind Cloudflare Access) and the
// local transcript viewer, straight from this database; this Worker no longer serves it publicly.

export interface WeeklyDigestRow {
  week_start: string;
  common_questions: string;
  unmet_asks: string;
  declined_paid_calls: number;
  unanswered_conversations: number;
  closing_asked: number;
  closing_answered: number;
  generated_at: string;
}

export async function insertWeeklyDigest(db: D1Database, row: WeeklyDigestRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO weekly_digests (week_start, common_questions, unmet_asks, declined_paid_calls, unanswered_conversations, closing_asked, closing_answered, generated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(week_start) DO UPDATE SET
         common_questions = excluded.common_questions,
         unmet_asks = excluded.unmet_asks,
         declined_paid_calls = excluded.declined_paid_calls,
         unanswered_conversations = excluded.unanswered_conversations,
         closing_asked = excluded.closing_asked,
         closing_answered = excluded.closing_answered,
         generated_at = excluded.generated_at`,
    )
    .bind(
      row.week_start,
      row.common_questions,
      row.unmet_asks,
      row.declined_paid_calls,
      row.unanswered_conversations,
      row.closing_asked,
      row.closing_answered,
      row.generated_at,
    )
    .run();
}

/** The user-visible text of every message sent in [weekStartIso, weekEndIso) — used only as
 * input to the weekly digest's clustering step, never returned from any endpoint verbatim. */
export async function getWeekUserMessages(
  db: D1Database,
  weekStartIso: string,
  weekEndIso: string,
): Promise<string[]> {
  const { results } = await db
    .prepare(
      "SELECT content FROM messages WHERE role = 'user' AND created_at >= ? AND created_at < ? " +
        "AND session_id NOT IN (SELECT session_id FROM conversations WHERE internal = 1)",
    )
    .bind(weekStartIso, weekEndIso)
    .all<{ content: string }>();
  return results.map((r) => r.content);
}

/**
 * Quotes offered with no paid call after, in MCP conversations only (2026-12-07). Only there can a
 * paid call be tied to the conversation: the payment server sets paid_call_followed when the same MCP
 * session pays (markPaidCallFollowed). Until then nothing set it, so this counted every quote as a
 * decline. Website and REST conversations cannot be followed to a payment and are not counted here.
 */
export const DECLINED_PAID_CALLS_SQL =
  "SELECT COUNT(*) as n FROM conversations WHERE internal = 0 AND channel = 'mcp' AND quote_offered = 1 " +
  "AND paid_call_followed = 0 AND last_message_at >= ? AND last_message_at < ?";

export async function countDeclinedPaidCalls(db: D1Database, weekStartIso: string, weekEndIso: string): Promise<number> {
  const row = await db
    .prepare(DECLINED_PAID_CALLS_SQL)
    .bind(weekStartIso, weekEndIso)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** Marks conversations whose last message was from the visitor and is now stale as "ended
 * without an answer" — run from the weekly digest job (see workers/index.ts's scheduled
 * handler), per the brief's own placement of this logic there rather than per-request. */
export async function markStaleConversationsUnanswered(db: D1Database, staleBeforeIso: string): Promise<void> {
  await db
    .prepare(
      `UPDATE conversations
       SET ended_without_answer = 1
       WHERE ended_without_answer = 0
         AND last_message_at < ?
         AND (SELECT role FROM messages WHERE messages.session_id = conversations.session_id ORDER BY id DESC LIMIT 1) = 'user'`,
    )
    .bind(staleBeforeIso)
    .run();
}

export async function countUnansweredInWeek(db: D1Database, weekStartIso: string, weekEndIso: string): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) as n FROM conversations WHERE internal = 0 AND ended_without_answer = 1 AND last_message_at >= ? AND last_message_at < ?",
    )
    .bind(weekStartIso, weekEndIso)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

/** 90-day retention for visitors' raw transcripts — weekly_digests rows are never touched, by design
 * (no per-visitor content in a digest to retain or delete), and neither are our own internal test
 * chats (owner's rule, 2026-12-03: our records are kept and labelled, never removed). */
export async function deleteOldConversations(db: D1Database, cutoffIso: string): Promise<void> {
  await db
    .prepare(
      "DELETE FROM messages WHERE session_id IN (SELECT session_id FROM conversations WHERE internal = 0 AND last_message_at < ?)",
    )
    .bind(cutoffIso)
    .run();
  await db.prepare("DELETE FROM conversations WHERE internal = 0 AND last_message_at < ?").bind(cutoffIso).run();
}

/**
 * The same MCP session that asked a question made a paid call (owner's decision, 2026-12-07). Called
 * by the payment server over the AgentAsk binding after the paid reply is sent, never on the payment's
 * path. MCP conversations only: a REST or website conversation has no session to follow. A session
 * that paid before it ever asked has no conversation yet, so nothing is marked: asked, then paid.
 */
export const MARK_PAID_CALL_FOLLOWED_SQL =
  "UPDATE conversations SET paid_call_followed = 1 WHERE session_id = ? AND channel = 'mcp' AND paid_call_followed = 0";

export async function markPaidCallFollowed(db: D1Database, sessionId: string): Promise<void> {
  await db.prepare(MARK_PAID_CALL_FOLLOWED_SQL).bind(sessionId).run();
}
