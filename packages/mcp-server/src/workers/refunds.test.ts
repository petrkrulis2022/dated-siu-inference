import { describe, expect, it } from "vitest";
import {
  d1RefundLookup,
  isAddress,
  isTransactionHash,
  REFUND_BY_TRANSACTION_SQL,
  REFUNDS_BY_PAYER_SQL,
  refundNotice,
  STATUS_MEANING,
  toRefundRecord,
} from "./refunds.js";

const TX = "0xB85BD5B61849E04A0BA9858518A4B3ACA35ACB8BA57F4739F3BBB2FA79586FFE";
const PAYER = "0xaa34bd941511cc82a19878e2efbe0bd7077e1db3";
const TREASURY = "0xB514882859f43DbF3df664C899D707f649E0CF4A";

describe("refundNotice", () => {
  it("names the refund's destination, its sender and where to follow it, by the lowercased transaction", () => {
    expect(
      refundNotice("https://mcp.touchstoneassay.com", {
        transaction: TX,
        payer: PAYER,
        payTo: TREASURY,
      }),
    ).toBe(
      `If it settled, it will be refunded in full to the paying address ${PAYER}, sent from ${TREASURY}, the address it paid. ` +
        `Its status: GET https://mcp.touchstoneassay.com/v1/refunds/${TX.toLowerCase()}. ` +
        "A new payment for this call is a separate purchase.",
    );
  });
});

describe("toRefundRecord", () => {
  const row = {
    tx: TX.toLowerCase(),
    network: "eip155:8453",
    payer: PAYER,
    pay_to: TREASURY,
    amount: "2000",
    status: "paid_not_delivered",
    noticed_at: "2026-12-07T00:45:23.000Z",
    refund_tx: null,
  };

  it("shows the amount in USDC, what the status means, and no refund until one is recorded", () => {
    expect(toRefundRecord(row)).toEqual({
      transaction: TX.toLowerCase(),
      network: "eip155:8453",
      payer: PAYER,
      paid_to: TREASURY,
      amount: "2000",
      usdc: "0.002",
      status: "paid_not_delivered",
      meaning: STATUS_MEANING.paid_not_delivered,
      noticed_at: "2026-12-07T00:45:23.000Z",
      refund_transaction: null,
    });
  });

  it("carries the refund's transaction once recorded, and whole amounts stay whole", () => {
    const r = toRefundRecord({
      ...row,
      status: "refunded",
      refund_tx: "0xrefund",
      amount: "1000000",
    });
    expect(r).toMatchObject({ status: "refunded", refund_transaction: "0xrefund", usdc: "1" });
  });

  it("never invents a status: an unknown one reads as still being checked", () => {
    expect(toRefundRecord({ ...row, status: "something-else" }).status).toBe("unconfirmed");
  });
});

describe("d1RefundLookup", () => {
  function fakeDb(rows: Record<string, unknown>[]) {
    const seen: { sql: string; values: unknown[] }[] = [];
    return {
      seen,
      db: {
        prepare(sql: string) {
          return {
            bind(...values: unknown[]) {
              seen.push({ sql, values });
              return { all: async <T>() => ({ results: rows as T[] }) };
            },
          };
        },
      },
    };
  }

  it("runs one constant SELECT per lookup, bound and lowercased", async () => {
    const { db, seen } = fakeDb([]);
    const lookup = d1RefundLookup(db);
    expect(await lookup.byTransaction(TX)).toBeUndefined();
    expect(await lookup.byPayer(PAYER.toUpperCase().replace("0X", "0x"))).toEqual([]);
    expect(seen).toEqual([
      { sql: REFUND_BY_TRANSACTION_SQL, values: [TX.toLowerCase()] },
      { sql: REFUNDS_BY_PAYER_SQL, values: [PAYER] },
    ]);
    for (const { sql } of seen) expect(sql).toMatch(/^SELECT /);
    // The private columns never leave the database.
    for (const { sql } of seen) expect(sql).not.toMatch(/\b(reason|note)\b/);
  });

  it("maps what it finds", async () => {
    const { db } = fakeDb([
      {
        tx: TX.toLowerCase(),
        network: "eip155:8453",
        payer: PAYER,
        pay_to: TREASURY,
        amount: "2000",
        status: "refunded",
        noticed_at: "2026-12-07T00:45:23.000Z",
        refund_tx: "0xr",
      },
    ]);
    expect(await d1RefundLookup(db).byTransaction(TX)).toMatchObject({
      status: "refunded",
      refund_transaction: "0xr",
      usdc: "0.002",
    });
  });
});

describe("input shapes", () => {
  it("accepts only a 32-byte hash and a 20-byte address", () => {
    expect(isTransactionHash(TX)).toBe(true);
    expect(isTransactionHash("0x1234")).toBe(false);
    expect(isTransactionHash(`${TX}00`)).toBe(false);
    expect(isAddress(PAYER)).toBe(true);
    expect(isAddress(TX)).toBe(false);
    expect(isAddress("aa34bd941511cc82a19878e2efbe0bd7077e1db3")).toBe(false);
  });
});
