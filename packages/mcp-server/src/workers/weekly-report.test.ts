import { describe, expect, it, vi } from "vitest";
import {
  COUNT_ROWS_SQL,
  PAID_ROWS_SQL,
  REPORT_FROM,
  buildWeeklyReport,
  reportWeek,
  sendWeeklyReport,
  type CountRow,
  type PaidRow,
  AGENT_ROWS_SQL,
  UNDELIVERED_COUNT_SQL,
  UNRECONCILED_COUNT_SQL,
  reclassAgents,
  viaLabel,
} from "./weekly-report.js";

const WEEK = {
  start: new Date("2026-11-23T00:00:00.000Z"),
  end: new Date("2026-11-30T00:00:00.000Z"),
};
const ORGANIC_A = "0xaaaa000000000000000000000000000000000001";
const ORGANIC_B = "0xbbbb000000000000000000000000000000000002";
const TEST_BUYER = "0x22e2f3427ffbf5d453649824c7bfcb6c8f12d743";

const paid = (over: Partial<PaidRow>): PaidRow => ({
  via: "direct",
  traffic: "internal",
  network: "eip155:8453",
  amount: "1000",
  payer: TEST_BUYER,
  ...over,
});

describe("reportWeek", () => {
  it("is the Monday-to-Monday UTC week before the run", () => {
    expect(reportWeek(new Date("2026-11-30T07:07:00.000Z"))).toEqual(WEEK);
  });

  it("on any later day of the week, still the last full week", () => {
    expect(reportWeek(new Date("2026-12-03T15:00:00.000Z"))).toEqual(WEEK);
    expect(reportWeek(new Date("2026-12-06T23:59:59.999Z"))).toEqual(WEEK);
  });

  it("at Monday 00:00 exactly, the week that just ended", () => {
    expect(reportWeek(new Date("2026-11-30T00:00:00.000Z"))).toEqual(WEEK);
  });
});

describe("the queries", () => {
  it("are fixed SELECTs over the paid log's classified view and the call counter, bound by the week only", () => {
    expect(PAID_ROWS_SQL).toBe(
      "SELECT via, traffic, network, amount, payer FROM settlements_classified WHERE at >= ?1 AND at < ?2",
    );
    expect(COUNT_ROWS_SQL).toBe(
      "SELECT via, kind, SUM(calls) AS calls FROM calls_daily WHERE day >= ?1 AND day < ?2 GROUP BY via, kind",
    );
  });
});

describe("buildWeeklyReport", () => {
  it("names the week in the subject", () => {
    expect(buildWeeklyReport({ ...WEEK, paid: [], counts: [] }).subject).toBe(
      "Touchstone: calls by listing, week of 2026-11-23",
    );
  });

  it("says plainly when nothing happened", () => {
    const { text } = buildWeeklyReport({ ...WEEK, paid: [], counts: [] });
    expect(text).toContain("Monday 2026-11-23 to Sunday 2026-11-29 (UTC)");
    expect(text).toContain("No paid calls this week.");
    expect(text).toContain("No free calls or 402s counted this week.");
  });

  it("splits paid calls by listing and traffic class, with calls, distinct wallets and the exact USDC received", () => {
    const rows: PaidRow[] = [
      paid({}),
      paid({ amount: "2000" }),
      paid({ via: "registry", traffic: "organic", payer: ORGANIC_A, amount: "1000" }),
      paid({
        via: "registry",
        traffic: "organic",
        payer: ORGANIC_A,
        network: "eip155:5042",
        amount: "1000",
      }),
      paid({ via: "registry", traffic: "organic", payer: ORGANIC_B, amount: "2000" }),
    ];
    const { text } = buildWeeklyReport({ ...WEEK, paid: rows, counts: [] });
    const line = (via: string, traffic: string) =>
      text.split("\n").find((l) => l.includes(via) && l.includes(traffic)) ?? "";
    // registry/organic: 3 calls, 2 wallets, 0.004000 USDC (Base and Arc are both USDC, 6 decimals)
    expect(line("registry", "unlabelled")).toMatch(/registry\s+unlabelled\s+3\s+2\s+0\.004000 USDC/);
    expect(line("untagged", "internal")).toMatch(/untagged\s+internal\s+2\s+1\s+0\.003000 USDC/);
    expect(text).toContain("Total: 5 paid calls, 0.007000 USDC. Unlabelled (to confirm): 3 calls from 2 wallets.");
  });

  it("lists every unlabelled paying wallet in full, never an internal one, and never calls them organic or sales", () => {
    const rows = [
      paid({ via: "registry", traffic: "organic", payer: ORGANIC_A }),
      paid({ via: "x402scan", traffic: "organic", payer: ORGANIC_B }),
      paid({ via: "x402scan", traffic: "organic", payer: ORGANIC_B }),
      paid({}),
    ];
    const { text } = buildWeeklyReport({ ...WEEK, paid: rows, counts: [] });
    expect(text).toMatch(new RegExp(`registry\\s+${ORGANIC_A}\\s+1 call\\b`));
    expect(text).toMatch(new RegExp(`x402scan\\s+${ORGANIC_B}\\s+2 calls`));
    expect(text).not.toContain(TEST_BUYER);
  });

  it("shows payments from before listing tags were tracked as untracked", () => {
    const { text } = buildWeeklyReport({ ...WEEK, paid: [paid({ via: null })], counts: [] });
    expect(text).toMatch(/\(untracked\)\s+internal\s+1/);
  });

  it("counts free calls and 402s by listing, with no traffic class (they carry no wallet)", () => {
    const counts: CountRow[] = [
      { via: "registry", kind: "free", calls: 12 },
      { via: "registry", kind: "challenge", calls: 5 },
      { via: "touchstone", kind: "free", calls: 30 },
      { via: "x402scan", kind: "challenge", calls: 2 },
      { via: "registry", kind: "paid", calls: 3 },
    ];
    const { text } = buildWeeklyReport({ ...WEEK, paid: [], counts });
    expect(text).toMatch(/registry\s+12\s+5/);
    expect(text).toMatch(/touchstone\s+30\s+0/);
    expect(text).toMatch(/x402scan\s+0\s+2/);
    expect(text).toContain("Total: 42 free calls, 7 402s shown.");
  });

  it("explains the classes and tags, including that crawlers also see 402s", () => {
    const { text } = buildWeeklyReport({ ...WEEK, paid: [], counts: [] });
    expect(text).toMatch(/internal = Touchstone's own wallets/);
    expect(text).toMatch(/"touchstone" = Touchstone's own services/);
    expect(text).toMatch(/crawlers/);
  });

  it("never uses floats: large atomic sums stay exact", () => {
    const rows = [paid({ amount: "9007199254740993" }), paid({ amount: "1" })];
    const { text } = buildWeeklyReport({ ...WEEK, paid: rows, counts: [] });
    expect(text).toContain("9007199254.740994 USDC");
  });

  it("keeps testnet money apart from mainnet money", () => {
    const rows = [paid({}), paid({ network: "eip155:84532", amount: "5000" })];
    const { text } = buildWeeklyReport({ ...WEEK, paid: rows, counts: [] });
    expect(text).toMatch(/0\.001000 USDC \+ 0\.005000 USDC \(testnet\)/);
  });
});

function fakeEnv(opts: { to?: string; noEmail?: boolean; sendThrows?: boolean } = {}) {
  const sent: unknown[] = [];
  const queries: { sql: string; args: unknown[] }[] = [];
  const env = {
    SETTLEMENTS: {
      prepare: (sql: string) => ({
        bind: (...args: unknown[]) => ({
          all: async () => {
            queries.push({ sql, args });
            if (sql === PAID_ROWS_SQL)
              return { results: [paid({ via: "registry", traffic: "organic", payer: ORGANIC_A })] };
            if (sql === AGENT_ROWS_SQL)
              return { results: [{ agent_class: "unknown", agent: "my-buyer-agent/1.0", calls: 3 }] };
            if (sql === UNRECONCILED_COUNT_SQL) return { results: [{ n: 2 }] };
            return { results: [{ via: "registry", kind: "free", calls: 4 }] };
          },
        }),
      }),
    },
    ...(opts.noEmail
      ? {}
      : {
          REPORT_EMAIL: {
            send: async (message: unknown) => {
              if (opts.sendThrows)
                throw Object.assign(new Error("rejected"), { code: "E_RATE_LIMIT_EXCEEDED" });
              sent.push(message);
              return { messageId: "msg-1" };
            },
          },
        }),
    ...(opts.to === undefined ? {} : { REPORT_TO: opts.to }),
  };
  return { env: env as never, sent, queries };
}

describe("sendWeeklyReport", () => {
  const NOW = new Date("2026-11-30T07:07:00.000Z");

  it("queries the week, then sends the report from reports@ to the secret recipient", async () => {
    const f = fakeEnv({ to: "owner@example.com" });
    const result = await sendWeeklyReport(f.env, NOW);
    expect(result).toEqual({
      sent: true,
      messageId: "msg-1",
      subject: "Touchstone: calls by listing, week of 2026-11-23",
    });
    expect(f.queries).toEqual([
      { sql: PAID_ROWS_SQL, args: ["2026-11-23T00:00:00.000Z", "2026-11-30T00:00:00.000Z"] },
      { sql: COUNT_ROWS_SQL, args: ["2026-11-23", "2026-11-30"] },
      { sql: UNDELIVERED_COUNT_SQL, args: [] },
      { sql: AGENT_ROWS_SQL, args: ["2026-11-23", "2026-11-30"] },
      { sql: UNRECONCILED_COUNT_SQL, args: [] },
    ]);
    expect(f.sent).toHaveLength(1);
    const message = f.sent[0] as { to: string; from: unknown; subject: string; text: string };
    expect(message.to).toBe("owner@example.com");
    expect(message.from).toEqual(REPORT_FROM);
    expect(REPORT_FROM.email).toBe("reports@touchstoneassay.com");
    expect(message.text).toContain(ORGANIC_A);
    expect(message.text).toContain("my-buyer-agent/1.0");
    expect(message.text).toContain("2 Gateway payments not yet traced to a settlement transaction");
  });

  it("skips, and says why, when the recipient secret is not set", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const f = fakeEnv();
    expect(await sendWeeklyReport(f.env, NOW)).toEqual({
      sent: false,
      reason: "REPORT_TO is not set",
    });
    expect(f.sent).toHaveLength(0);
    log.mockRestore();
  });

  it("skips when the email binding is absent (the testbed deployment)", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const f = fakeEnv({ to: "owner@example.com", noEmail: true });
    expect(await sendWeeklyReport(f.env, NOW)).toEqual({
      sent: false,
      reason: "no REPORT_EMAIL binding",
    });
    log.mockRestore();
  });

  it("reports a refused send with its code, and never logs the recipient", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const f = fakeEnv({ to: "owner@example.com", sendThrows: true });
    expect(await sendWeeklyReport(f.env, NOW)).toEqual({
      sent: false,
      reason: "send failed: E_RATE_LIMIT_EXCEEDED",
    });
    for (const call of err.mock.calls)
      expect(JSON.stringify(call)).not.toContain("owner@example.com");
    err.mockRestore();
  });
});

describe("the 402s-by-agent section", () => {
  const week = { start: new Date("2026-11-30T00:00:00Z"), end: new Date("2026-12-07T00:00:00Z"), paid: [], counts: [] };

  it("lists unknown agents first, then monitors, then us, busiest first, with totals", () => {
    const { text } = buildWeeklyReport({
      ...week,
      agents: [
        { agent_class: "monitor", agent: "x402-observer/1.0 (uptime+trust monitor)", calls: 24 },
        { agent_class: "unknown", agent: "node", calls: 72 },
        { agent_class: "us", agent: "touchstone-internal-test", calls: 4 },
        { agent_class: "unknown", agent: "my-buyer-agent/1.0", calls: 2 },
      ],
      unreconciled: 0,
    });
    const section = text.slice(text.indexOf("402s BY AGENT STRING"));
    const order = ["Unknown", "    72  node", "     2  my-buyer-agent/1.0", "Known monitors", "x402-observer", "Us (", "touchstone-internal-test"];
    let at = 0;
    for (const piece of order) {
      const i = section.indexOf(piece, at);
      expect(i, piece).toBeGreaterThanOrEqual(0);
      at = i;
    }
    expect(section).toContain("Unknown (look here for a buyer who failed to pay): 74 402s");
    expect(text).toContain("Every Gateway payment is traced to its settlement transaction.");
  });

  it("says when the agent counts could not be read, rather than showing nothing", () => {
    const { text } = buildWeeklyReport({ ...week });
    expect(text).toContain("Not available this week");
    expect(text).not.toContain("traced to");
  });
});

describe("paid delivery checks", () => {
  it("are their own line, never sales and never unlabelled", () => {
    const { text } = buildWeeklyReport({
      start: new Date("2026-11-30T00:00:00Z"),
      end: new Date("2026-12-07T00:00:00Z"),
      paid: [paid({ via: "direct", traffic: "verifier", payer: ORGANIC_A }), paid({ via: "direct", traffic: "verifier", payer: ORGANIC_B })],
      counts: [],
    });
    expect(text).toMatch(/untagged\s+verifier\s+2\s+2/);
    expect(text).toContain("Unlabelled (to confirm): 0 calls from 0 wallets. Paid delivery checks: 2 calls (third-party checkers, never sales).");
  });
});

describe("the report's classes", () => {
  it("never says organic: a wallet off the label list is unlabelled until the owner confirms it", () => {
    const { text } = buildWeeklyReport({
      start: new Date("2026-11-30T00:00:00Z"),
      end: new Date("2026-12-07T00:00:00Z"),
      paid: [paid({ via: "x402scan", traffic: "organic", payer: ORGANIC_A }), paid({ via: "direct", traffic: "confirmed", payer: ORGANIC_B })],
      counts: [],
    });
    expect(text.toLowerCase()).not.toContain("organic");
    expect(text).toMatch(/x402scan\s+unlabelled\s+1\s+1/);
    expect(text).toMatch(/untagged\s+sale\s+1\s+1/);
    expect(text).not.toMatch(/^\s+direct\s/m);
  });
});

describe("agent strings in the report", () => {
  it("re-classes stored rows with today's list, keeps us as stored, and merges what lands together", () => {
    expect(
      reclassAgents([
        { agent_class: "unknown", agent: "x402-census-probe/2.1 (independent index research)", calls: 8 },
        { agent_class: "unknown", agent: "node", calls: 7 },
        { agent_class: "us", agent: "node", calls: 2 },
        { agent_class: "monitor", agent: "x402-census-probe/2.1 (independent index research)", calls: 1 },
      ]).sort((a, b) => a.agent_class.localeCompare(b.agent_class)),
    ).toEqual([
      { agent_class: "monitor", agent: "x402-census-probe/2.1 (independent index research)", calls: 9 },
      { agent_class: "unknown", agent: "node", calls: 7 },
      { agent_class: "us", agent: "node", calls: 2 },
    ]);
  });

  it("calls a missing ?via= tag untagged, never direct", () => {
    expect(viaLabel("direct")).toBe("untagged");
    expect(viaLabel("")).toBe("untagged");
    expect(viaLabel(null)).toBe("(untracked)");
    expect(viaLabel("registry")).toBe("registry");
  });
});

describe("payments settled without a result (2026-12-07)", () => {
  it("get their own line, by status, and none when there are none", async () => {
    const { buildWeeklyReport } = await import("./weekly-report.js");
    const base = { start: new Date("2026-12-07T00:00:00Z"), end: new Date("2026-12-14T00:00:00Z"), paid: [], counts: [] };
    const withRows = buildWeeklyReport({
      ...base,
      undelivered: [
        { status: "refunded", n: 1 },
        { status: "unconfirmed", n: 1 },
      ],
    } as never);
    expect(withRows.text).toContain("Paid without a result (all time): 1 payment, 1 refunded, 0 not yet refunded. Still being re-checked: 1. Not paid after all: 0.");
    expect(buildWeeklyReport({ ...base, undelivered: [] } as never).text).not.toContain("Paid without a result");
  });
});
