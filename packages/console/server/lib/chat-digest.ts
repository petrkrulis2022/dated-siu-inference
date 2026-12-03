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
export const CHAT_TODAY_SQL =
  `SELECT (SELECT COUNT(*) FROM conversations WHERE ${VISITOR} AND last_message_at >= ${TODAY_START}) AS conversations, ` +
  `(SELECT COUNT(*) FROM messages WHERE ${VISITOR_SESSIONS} AND created_at >= ${TODAY_START}) AS messages, ` +
  `(SELECT COUNT(*) FROM conversations WHERE ${VISITOR} AND closing_asked_at IS NOT NULL) AS closing_asked, ` +
  `(SELECT COALESCE(SUM(closing_answered), 0) FROM conversations WHERE ${VISITOR}) AS closing_answered`;
export const CHAT_COSTS_TODAY_SQL = `SELECT cost_usd FROM messages WHERE ${VISITOR_SESSIONS} AND cost_usd IS NOT NULL AND created_at >= ${TODAY_START}`;

export const CHAT_DIGEST_STATEMENTS = [
  CHAT_DIGEST_SQL,
  CHAT_TODAY_SQL,
  CHAT_COSTS_TODAY_SQL,
] as const;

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
  today: { conversations: number; messages: number; spent_usd: string };
  /** The closing question across every conversation kept (90 days). */
  closing: { asked: number; answered: number };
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
  costRows: readonly { cost_usd: string }[],
): ChatDigestReport {
  const d = digestRows[0];
  const t = todayRows[0] ?? {};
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
    },
    closing: { asked: num(t.closing_asked), answered: num(t.closing_answered) },
  };
}
