import { afterEach, describe, expect, it, vi } from "vitest";
import {
  awaitPaywall,
  latePaymentFrom,
  payerFrom,
  paywallTimeoutNotice,
} from "./paywall-deadline.js";
import type { LatePayment } from "./undelivered.js";

const BUYER = "0xbEee12b73446388f849CD21BBE17871121341d00";
const TREASURY = "0xB514882859f43DbF3df664C899D707f649E0CF4A";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/** A buyer's x402 v2 PAYMENT-SIGNATURE header, as a client sends it. */
const signature = Buffer.from(
  JSON.stringify({
    x402Version: 2,
    accepted: {
      scheme: "exact",
      network: "eip155:8453",
      asset: USDC,
      amount: "2000",
      payTo: TREASURY,
    },
    payload: {
      signature: "0xsig",
      authorization: {
        from: BUYER,
        to: TREASURY,
        value: "2000",
        validAfter: "0",
        validBefore: "9999999999",
        nonce: `0x${"11".repeat(32)}`,
      },
    },
  }),
).toString("base64");

/** A paywall run the test finishes by hand: `clear` as the paywall's next(), `refuse` as its res.end(). */
function run() {
  const req: { headers: Record<string, string>; payment?: Record<string, string> } = {
    headers: { "payment-signature": signature },
  };
  let nextCalled = false;
  let finish!: () => void;
  const settled = new Promise<void>((resolve) => (finish = resolve));
  return {
    shim: { req, settled, nextCalled: () => nextCalled },
    clear: (payment: Record<string, string>) => {
      req.payment = payment;
      nextCalled = true;
      finish();
    },
    refuse: () => finish(),
  };
}

function ctx() {
  const kept: Promise<unknown>[] = [];
  return { waitUntil: (p: Promise<unknown>) => void kept.push(p), kept };
}

afterEach(() => vi.useRealTimers());

describe("awaitPaywall", () => {
  it("a paywall that answers in time: true, and nothing is kept after the reply", async () => {
    const r = run();
    const c = ctx();
    r.refuse();
    expect(await awaitPaywall(r.shim, c, vi.fn())).toBe(true);
    expect(c.kept).toEqual([]);
  });

  it("a payment that clears after the limit is followed after the reply and recorded as paid without its result", async () => {
    vi.useFakeTimers();
    const r = run();
    const c = ctx();
    const late: LatePayment[] = [];
    const answered = awaitPaywall(r.shim, c, async (l) => void late.push(l), 45_000);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await answered).toBe(false);
    expect(c.kept).toHaveLength(1);

    // Circle's Gateway settles at last: its transfer id and its own payer and amount strings.
    r.clear({ payer: BUYER, amount: "$0.002", network: "eip155:8453", transaction: "0xlate" });
    await Promise.all(c.kept);
    expect(late).toEqual([
      {
        transaction: "0xlate",
        payer: BUYER,
        network: "eip155:8453",
        asset: USDC,
        payTo: TREASURY,
        amount: "2000",
      },
    ]);
  });

  it("a payment refused after the limit needs nothing: nothing was taken", async () => {
    vi.useFakeTimers();
    const r = run();
    const c = ctx();
    const onLate = vi.fn();
    const answered = awaitPaywall(r.shim, c, onLate, 45_000);
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await answered).toBe(false);
    r.refuse();
    await Promise.all(c.kept);
    expect(onLate).not.toHaveBeenCalled();
  });

  it("a recorder that throws is logged, never thrown into the runtime", async () => {
    vi.useFakeTimers();
    const r = run();
    const c = ctx();
    const answered = awaitPaywall(
      r.shim,
      c,
      async () => Promise.reject(new Error("database down")),
      45_000,
    );
    await vi.advanceTimersByTimeAsync(45_000);
    await answered;
    r.clear({ payer: BUYER, network: "eip155:8453", transaction: "0xlate" });
    await expect(Promise.all(c.kept)).resolves.toBeDefined();
  });
});

describe("latePaymentFrom and payerFrom", () => {
  it("nothing cleared, nothing to record", () => {
    expect(latePaymentFrom({ headers: { "payment-signature": signature } })).toBeUndefined();
  });

  it("the paying address comes from the buyer's signed authorization when the paywall left none", () => {
    const req = {
      headers: { "payment-signature": signature },
      payment: { network: "eip155:8453", transaction: "0xt" },
    };
    expect(latePaymentFrom(req)).toMatchObject({ payer: BUYER, amount: "2000" });
    expect(payerFrom(req)).toBe(BUYER);
  });

  it("a header that is not a signed payment gives no payer", () => {
    expect(payerFrom({ headers: { "payment-signature": "not base64 json" } })).toBeUndefined();
    expect(payerFrom({ headers: {} })).toBeUndefined();
  });
});

describe("paywallTimeoutNotice", () => {
  it("no longer says nothing was delivered as if nothing was charged: a late payment is refunded, and where to look", () => {
    const text = paywallTimeoutNotice("https://mcp.example", BUYER, true);
    expect(text).toContain("did not complete within 45 seconds");
    expect(text).toContain("refunded in full to the paying address");
    expect(text).toContain(`GET https://mcp.example/v1/refunds?payer=${BUYER}`);
    expect(text).not.toContain("Nothing was delivered");
  });

  it("without the refund lookup, no address to look at", () => {
    expect(paywallTimeoutNotice("https://mcp.example", undefined, false)).not.toContain(
      "/v1/refunds",
    );
    expect(paywallTimeoutNotice("https://mcp.example", undefined, true)).toContain(
      "payer=<your paying address>",
    );
  });
});
