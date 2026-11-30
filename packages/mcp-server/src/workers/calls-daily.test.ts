import { describe, expect, it } from "vitest";
import { CALLS_DAILY_SCHEMA, countCall, utcDay } from "./calls-daily.js";

function fakeDb(options: { throws?: boolean } = {}) {
  const statements: { sql: string; args: unknown[] }[] = [];
  return {
    statements,
    db: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          run: async () => {
            if (options.throws) throw new Error("D1 unavailable");
            statements.push({ sql, args });
            return { success: true };
          },
        }),
      }),
    } as never,
  };
}

describe("CALLS_DAILY_SCHEMA", () => {
  it("only ever creates a new table: no ALTER, no DROP, nothing that touches an existing table or view", () => {
    expect(CALLS_DAILY_SCHEMA).toMatch(/^CREATE TABLE IF NOT EXISTS calls_daily \(/);
    expect(CALLS_DAILY_SCHEMA).not.toMatch(
      /\b(ALTER|DROP|DELETE|UPDATE|INSERT|settlements|wallet_labels)\b/i,
    );
    expect(CALLS_DAILY_SCHEMA.match(/;/g)).toHaveLength(1);
  });

  it("keys one counter per day, tool, listing and kind", () => {
    expect(CALLS_DAILY_SCHEMA).toMatch(/PRIMARY KEY \(day, tool, via, kind\)/);
    expect(CALLS_DAILY_SCHEMA).toMatch(/CHECK \(kind IN \('free', 'paid', 'challenge'\)\)/);
  });
});

describe("utcDay", () => {
  it("is the UTC calendar day, whatever the local time zone", () => {
    expect(utcDay(new Date("2026-11-30T23:59:59.999Z"))).toBe("2026-11-30");
    expect(utcDay(new Date("2026-12-01T00:00:00.000Z"))).toBe("2026-12-01");
  });
});

describe("countCall", () => {
  it("adds one to the day's counter for that tool, listing and kind, creating it if needed", async () => {
    const f = fakeDb();
    await countCall(f.db, { day: "2026-11-30", tool: "get_index", via: "registry", kind: "free" });
    expect(f.statements).toHaveLength(1);
    expect(f.statements[0]?.sql).toMatch(
      /^INSERT INTO calls_daily \(day, tool, via, kind, calls\) VALUES \(\?1, \?2, \?3, \?4, 1\)/,
    );
    expect(f.statements[0]?.sql).toMatch(
      /ON CONFLICT\(day, tool, via, kind\) DO UPDATE SET calls = calls \+ 1/,
    );
    expect(f.statements[0]?.args).toEqual(["2026-11-30", "get_index", "registry", "free"]);
  });

  it("never throws: a database failure is reported and swallowed, so it can never fail a call", async () => {
    const errors: unknown[] = [];
    await expect(
      countCall(
        fakeDb({ throws: true }).db,
        { day: "2026-11-30", tool: "get_quote", via: "direct", kind: "paid" },
        (e) => errors.push(e),
      ),
    ).resolves.toBeUndefined();
    expect(errors).toHaveLength(1);
  });

  it("does nothing without a database binding", async () => {
    await expect(
      countCall(undefined, { day: "2026-11-30", tool: "get_index", via: "direct", kind: "free" }),
    ).resolves.toBeUndefined();
  });
});
