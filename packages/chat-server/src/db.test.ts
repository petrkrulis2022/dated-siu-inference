import { describe, expect, it } from "vitest";
import {
  CLOSING_IN_WEEK_SQL,
  countClosingInWeek,
  countDeclinedPaidCalls,
  DECLINED_PAID_CALLS_SQL,
  ensureConversation,
  MARK_PAID_CALL_FOLLOWED_SQL,
  markPaidCallFollowed,
} from "./db.js";

/** Records every statement and its bound values; answers first() with a fixed row. */
function fakeDb(firstRow: Record<string, unknown> = {}) {
  const seen: { sql: string; values: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      const statement = (values: unknown[]) => ({
        run: async () => {
          seen.push({ sql, values });
          return {};
        },
        first: async () => {
          seen.push({ sql, values });
          return firstRow;
        },
      });
      return { bind: (...values: unknown[]) => statement(values), ...statement([]) };
    },
  };
  return { db: db as unknown as D1Database, seen };
}

describe("ensureConversation (2026-12-07)", () => {
  it("stores no IP hash with the conversation", async () => {
    const { db, seen } = fakeDb();
    await ensureConversation(db, "s1", "agent", "2026-12-07T10:00:00.000Z", null, "mcp");
    expect(seen[0]?.sql).toMatch(/VALUES \(\?, \?, NULL, /);
    expect(seen[0]?.values).toEqual(["s1", "agent", "2026-12-07T10:00:00.000Z", "2026-12-07T10:00:00.000Z", 0, null, "mcp"]);
  });
});

describe("asked, then paid (2026-12-07)", () => {
  it("marks only an MCP conversation, and only once", async () => {
    const { db, seen } = fakeDb();
    await markPaidCallFollowed(db, "0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f");
    expect(seen).toEqual([{ sql: MARK_PAID_CALL_FOLLOWED_SQL, values: ["0b5c3f0e-1d2a-4c3b-9e8f-7a6b5c4d3e2f"] }]);
    expect(MARK_PAID_CALL_FOLLOWED_SQL).toMatch(/channel = 'mcp'/);
    expect(MARK_PAID_CALL_FOLLOWED_SQL).toMatch(/^UPDATE conversations SET paid_call_followed = 1 /);
  });

  it("declines are counted only where a payment can be followed: MCP conversations", async () => {
    const { db, seen } = fakeDb({ n: 2 });
    expect(await countDeclinedPaidCalls(db, "a", "b")).toBe(2);
    expect(seen[0]?.sql).toBe(DECLINED_PAID_CALLS_SQL);
    expect(DECLINED_PAID_CALLS_SQL).toMatch(/channel = 'mcp'/);
  });
});

describe("the weekly closing-question count is the website's alone (2026-12-07)", () => {
  it("leaves agent conversations out", async () => {
    const { db, seen } = fakeDb({ asked: 3, answered: 1 });
    expect(await countClosingInWeek(db, "a", "b")).toEqual({ asked: 3, answered: 1 });
    expect(seen[0]?.sql).toBe(CLOSING_IN_WEEK_SQL);
    expect(CLOSING_IN_WEEK_SQL).toMatch(/channel = 'widget'/);
  });
});
