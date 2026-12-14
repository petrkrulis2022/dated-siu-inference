import { describe, expect, it } from "vitest";
import {
  latePaymentRecorder,
  recheckUndelivered,
  recordLatePayment,
  recordUndelivered,
  UNDELIVERED_SCHEMA,
  type LatePayment,
} from "./undelivered.js";
import type { ReceiptState } from "../payment-guards.js";

const NOW = new Date("2026-12-07T01:00:00Z");

interface Row {
  tx: string;
  network: string;
  asset: string;
  payer: string;
  pay_to: string;
  amount: string;
  noticed_at: string;
  status?: string;
}

function fakeDb(rows: Row[] = []) {
  const writes: { sql: string; args: unknown[] }[] = [];
  const db = {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            run: async () => {
              writes.push({ sql, args });
              return {};
            },
            all: async <T>() => ({ results: rows as unknown as T[] }),
          };
        },
      };
    },
  };
  return { db, writes };
}

function alerts() {
  const sent: { key: string; subject: string; text: string }[] = [];
  return { sink: { alert: async (key: string, subject: string, text: string) => void sent.push({ key, subject, text }) }, sent };
}

const row = (over: Partial<Row> = {}): Row => ({
  tx: "0xb85b",
  network: "eip155:8453",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payer: "0xaa34bd941511cc82a19878e2efbe0bd7077e1db3",
  pay_to: "0xB514882859f43DbF3df664C899D707f649E0CF4A",
  amount: "2000",
  noticed_at: "2026-12-07T00:45:40.000Z",
  ...over,
});

describe("recordUndelivered", () => {
  it("writes the payment at once as unconfirmed, and never twice", async () => {
    const { db, writes } = fakeDb();
    await recordUndelivered(
      db,
      {
        transaction: "0xB85B",
        payer: "0xaa34",
        reason: "the settlement was not confirmed in time (ConfirmTimeoutError)",
        network: "eip155:8453",
        asset: "0xUSDC",
        payTo: "0xTreasury",
        amount: "2000",
      },
      NOW,
    );
    expect(writes[0]?.sql).toMatch(/INSERT INTO undelivered_settlements .* 'unconfirmed'.* ON CONFLICT\(tx\) DO NOTHING/);
    expect(writes[0]?.args).toEqual([
      "0xb85b",
      "eip155:8453",
      "0xUSDC",
      "0xaa34",
      "0xTreasury",
      "2000",
      "the settlement was not confirmed in time (ConfirmTimeoutError)",
      NOW.toISOString(),
    ]);
  });

  it("the table keeps every row: its statuses move forward, nothing deletes", () => {
    expect(UNDELIVERED_SCHEMA).toMatch(/'unconfirmed', 'paid_not_delivered', 'not_paid', 'refunded'/);
    expect(UNDELIVERED_SCHEMA).toMatch(/refund_tx TEXT/);
  });
});

describe("recheckUndelivered", () => {
  const urls = () => ["https://main", "https://backup"];

  it("a payment that landed becomes paid_not_delivered, and the owner is told how to refund", async () => {
    const { db, writes } = fakeDb([row()]);
    const a = alerts();
    const r = await recheckUndelivered(db, urls, a.sink, NOW, async () => ({ state: "paid", gasUsed: "1", effectiveGasPriceWei: "1" }));
    expect(r.paidNotDelivered).toEqual(["0xb85b"]);
    expect(writes[0]?.sql).toMatch(/SET status = 'paid_not_delivered'/);
    expect(a.sent[0]?.subject).toBe("Touchstone: a buyer paid without a result");
    expect(a.sent[0]?.text).toContain("0.002 USDC from 0xaa34bd941511cc82a19878e2efbe0bd7077e1db3");
    expect(a.sent[0]?.text).toContain("SET status = 'refunded'");
  });

  it("a transaction that did not pay becomes not_paid", async () => {
    const { db, writes } = fakeDb([row()]);
    const a = alerts();
    const r = await recheckUndelivered(db, urls, a.sink, NOW, async () => ({ state: "not-paid" }));
    expect(r.notPaid).toEqual(["0xb85b"]);
    expect(writes[0]?.sql).toMatch(/SET status = 'not_paid'/);
    expect(a.sent[0]?.text).toContain("nothing to refund");
  });

  it("no receipt yet: looked at again later; after 24 hours, taken as never mined", async () => {
    const pending = async (): Promise<ReceiptState> => ({ state: "pending" });
    const recent = fakeDb([row()]);
    expect((await recheckUndelivered(recent.db, urls, alerts().sink, NOW, pending)).stillPending).toBe(1);
    expect(recent.writes[0]?.sql).toMatch(/SET checked_at = \?2 WHERE tx/);

    const old = fakeDb([row({ noticed_at: "2026-12-05T00:00:00.000Z" })]);
    const r = await recheckUndelivered(old.db, urls, alerts().sink, NOW, pending);
    expect(r.notPaid).toEqual(["0xb85b"]);
    expect(old.writes[0]?.args).toContain("no receipt on any RPC after 24 hours");
  });

  it("never throws when the database cannot be read", async () => {
    const broken = {
      prepare: () => ({ bind: () => ({ run: async () => ({}), all: async () => Promise.reject(new Error("no such table")) }) }),
    };
    expect(await recheckUndelivered(broken as never, urls, alerts().sink, NOW)).toEqual({
      checked: 0,
      paidNotDelivered: [],
      notPaid: [],
      stillPending: 0,
    });
  });
});

// ---- a payment that cleared after the route had answered (2026-12-14, ./paywall-deadline.ts) ----

const late: LatePayment = {
  transaction: "0xLATE",
  payer: "0xaa34bd941511cc82a19878e2efbe0bd7077e1db3",
  network: "eip155:8453",
  asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  payTo: "0xB514882859f43DbF3df664C899D707f649E0CF4A",
  amount: "2000",
};

describe("recordLatePayment", () => {
  it("writes it as paid_not_delivered at once: the paywall saw it settle, so the 15-minute re-check leaves it alone", async () => {
    const { db, writes } = fakeDb();
    await recordLatePayment(db, late, NOW);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.sql).toContain("'paid_not_delivered'");
    expect(writes[0]?.sql).toContain("ON CONFLICT(tx) DO NOTHING");
    expect(writes[0]?.args).toEqual([
      "0xlate",
      late.network,
      late.asset,
      late.payer,
      late.payTo,
      "2000",
      expect.stringContaining("45-second limit"),
      NOW.toISOString(),
    ]);
  });
});

describe("latePaymentRecorder", () => {
  it("records it and tells the owner a refund is due, and how to mark it sent", async () => {
    const { db, writes } = fakeDb();
    const a = alerts();
    await latePaymentRecorder(db, a.sink, () => NOW)(late);
    expect(writes).toHaveLength(1);
    expect(a.sent).toEqual([
      {
        key: "undelivered-paid-0xlate",
        subject: "Touchstone: a buyer paid without a result",
        text: expect.stringContaining("send 0.002 USDC to 0xaa34bd941511cc82a19878e2efbe0bd7077e1db3"),
      },
    ]);
  });

  it("a record that fails still reaches the owner, saying it was not recorded", async () => {
    const a = alerts();
    const broken = {
      prepare: () => ({
        bind: () => ({
          run: async () => Promise.reject(new Error("database down")),
          all: async <T>() => ({ results: [] as T[] }),
        }),
      }),
    };
    await latePaymentRecorder(broken, a.sink, () => NOW)(late);
    expect(a.sent[0]?.text).toContain("could NOT be recorded");
  });
});
