import type { D1Database } from "@cloudflare/workers-types";

/**
 * A daily counter of every call by listing, for the weekly report (./weekly-report.ts; owner's
 * decision, 2026-11-30). The settlement log records each PAID call with its wallet; free calls and
 * the 402 challenges an agent sees before paying carry no wallet, so they are counted here by day,
 * tool and listing only, never by caller.
 *
 * Lives in the settlement database (`touchstone-settlements`) as a NEW table: CALLS_DAILY_SCHEMA only
 * ever creates it, and nothing here alters, drops or writes any existing table or view (owner's
 * condition). Applied by hand, as the database has no migrations table:
 *   npx wrangler d1 execute touchstone-settlements --remote --command "<CALLS_DAILY_SCHEMA>"
 */
export type CallKind = "free" | "paid" | "challenge";

export const CALLS_DAILY_SCHEMA = `CREATE TABLE IF NOT EXISTS calls_daily (
  day TEXT NOT NULL,
  tool TEXT NOT NULL,
  via TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('free', 'paid', 'challenge')),
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, tool, via, kind)
);`;

export interface CallCount {
  /** UTC calendar day, YYYY-MM-DD */
  day: string;
  tool: string;
  /** The listing that brought the call (./channel.ts) */
  via: string;
  kind: CallKind;
}

export function utcDay(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * Adds one to the day's counter. Never throws: like the usage analytics and the settlement log, the
 * counter must not be able to fail or slow a call (callers pass it to ctx.waitUntil).
 */
export async function countCall(
  db: Pick<D1Database, "prepare"> | undefined,
  count: CallCount,
  onError: (err: unknown) => void = () => undefined,
): Promise<void> {
  if (!db) return;
  try {
    await db
      .prepare(
        "INSERT INTO calls_daily (day, tool, via, kind, calls) VALUES (?1, ?2, ?3, ?4, 1) " +
          "ON CONFLICT(day, tool, via, kind) DO UPDATE SET calls = calls + 1",
      )
      .bind(count.day, count.tool, count.via, count.kind)
      .run();
  } catch (err) {
    onError(err);
  }
}
