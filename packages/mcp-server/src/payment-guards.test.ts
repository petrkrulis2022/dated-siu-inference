import { describe, expect, it, vi } from "vitest";
import {
  checkAuthorizationTerms,
  checkSettlementOnce,
  confirmWith,
  ConfirmTimeoutError,
  d1NonceStore,
  GUARD_BUDGET_MS,
  guardedSettler,
  NOT_IN_TIME,
  type ConfirmOnChain,
  type GetReceipt,
  type NonceStore,
  type ReceiptLike,
} from "./payment-guards.js";
import { BASE_MAINNET_USDC, exactRequirementsFor, type PaymentPayload, type SelfSettler } from "./self-settled.js";

const TREASURY = "0xB514882859f43DbF3df664C899D707f649E0CF4A";
const BUYER = "0xbEee12b73446388f849CD21BBE17871121341d00";
const NOW = new Date("2026-12-02T12:00:00Z");
const T = Math.floor(NOW.getTime() / 1000);
const requirements = exactRequirementsFor(BASE_MAINNET_USDC, "$0.001", TREASURY); // 2000 units, 300 s

function payment(over: Record<string, unknown> = {}): PaymentPayload {
  return {
    x402Version: 2,
    accepted: requirements,
    payload: {
      signature: "0xsig",
      authorization: {
        from: BUYER,
        to: TREASURY,
        value: "2000",
        validAfter: String(T - 600),
        validBefore: String(T + 300),
        nonce: `0x${"11".repeat(32)}`,
        ...over,
      },
    },
  } as unknown as PaymentPayload;
}

describe("checkAuthorizationTerms", () => {
  it("accepts the server's own terms, with the $0.002 minimum applied", () => {
    expect(requirements.amount).toBe("2000");
    expect(checkAuthorizationTerms(payment(), requirements, NOW)).toBeUndefined();
  });

  it.each([
    [{ to: BUYER }, "payee is not the treasury"],
    [{ value: "1999" }, "authorized value is below the price"],
    [{ validAfter: String(T + 3600) }, "authorization is not valid yet"],
    [{ validBefore: String(T) }, "authorization has expired"],
    [{ validBefore: String(T + 7 * 24 * 3600) }, "authorization outlives the 402's timeout"],
    [{ nonce: "0x12" }, "malformed nonce"],
    [{ value: "lots" }, "malformed authorization"],
  ])("refuses %o", (over, reason) => {
    expect(checkAuthorizationTerms(payment(over), requirements, NOW)).toBe(reason);
  });

  it("refuses a payload with no EIP-3009 authorization", () => {
    const p = { x402Version: 2, accepted: requirements, payload: { signature: "0x" } } as unknown as PaymentPayload;
    expect(checkAuthorizationTerms(p, requirements, NOW)).toBe("not an EIP-3009 authorization");
  });
});

describe("d1NonceStore", () => {
  it("claims a nonce once: an insert that changes nothing means it was taken", async () => {
    const seen = new Set<string>();
    const sql: string[] = [];
    const db = {
      prepare: (q: string) => {
        sql.push(q);
        return {
          bind: (...v: unknown[]) => ({
            run: async () => {
              const k = v.slice(0, 4).join("|");
              const fresh = !seen.has(k);
              seen.add(k);
              return { meta: { changes: fresh ? 1 : 0 } };
            },
          }),
        };
      },
    };
    const store = d1NonceStore(db, () => NOW);
    const key = { network: "eip155:8453", asset: "0xA", from: "0xB", nonce: "0xC" };
    expect(await store.claim(key)).toBe(true);
    expect(await store.claim({ ...key, from: "0xb", nonce: "0xc" })).toBe(false); // case does not dodge it
    expect(sql[0]).toMatch(/^INSERT INTO payment_nonces .* ON CONFLICT DO NOTHING$/);
  });
});

describe("guardedSettler", () => {
  const settled = { ok: true as const, payer: BUYER, transaction: "0xtx", network: "eip155:8453", settledBy: "facilitator" as const };

  function setup(opts: { claim?: NonceStore["claim"]; confirm?: ConfirmOnChain; inner?: SelfSettler } = {}) {
    const inner = opts.inner ?? { verifyAndSettle: vi.fn(async () => settled) };
    const confirm: ConfirmOnChain = opts.confirm ?? (async () => ({ gasUsed: "61000", effectiveGasPriceWei: "6000000" }));
    const onUnconfirmed = vi.fn();
    const g = guardedSettler(inner, {
      rpcUrls: ["https://rpc"],
      nonces: { claim: opts.claim ?? (async () => true) },
      confirm,
      now: () => NOW,
      onUnconfirmed,
    });
    return { g, inner, onUnconfirmed };
  }

  it("serves only after the receipt shows the treasury paid, and carries the gas it used", async () => {
    const confirm = vi.fn<ConfirmOnChain>(async () => ({ gasUsed: "61000", effectiveGasPriceWei: "6000000" }));
    const { g } = setup({ confirm });
    expect(await g.verifyAndSettle(payment(), requirements)).toMatchObject({
      ok: true,
      transaction: "0xtx",
      unconfirmed: false,
      gasUsed: "61000",
      effectiveGasPriceWei: "6000000",
    });
    expect(confirm).toHaveBeenCalledWith({
      rpcUrls: ["https://rpc"],
      transaction: "0xtx",
      asset: requirements.asset,
      from: BUYER,
      to: requirements.payTo,
      minValue: 2000n,
      timeoutMs: GUARD_BUDGET_MS,
    });
  });

  it("a settlement the chain does not confirm is not served, and the owner is told", async () => {
    const { g, onUnconfirmed } = setup({ confirm: async () => undefined });
    const outcome = await g.verifyAndSettle(payment(), requirements);
    expect(outcome.ok).toBe(false);
    expect(onUnconfirmed).toHaveBeenCalledWith(expect.objectContaining({ transaction: "0xtx" }));
  });

  it("tells the buyer, in the refusal, what happens to a payment it could not confirm", async () => {
    const inner = { verifyAndSettle: vi.fn(async () => settled) };
    const notice = vi.fn((d: { transaction: string; payer: string; payTo: string }) =>
      `If it settled, it will be refunded to ${d.payer} from ${d.payTo}; status at /v1/refunds/${d.transaction}.`,
    );
    const g = guardedSettler(inner, {
      rpcUrls: ["https://rpc"],
      nonces: { claim: async () => true },
      confirm: async () => {
        throw Object.assign(new Error("timeout"), { name: "WaitForTransactionReceiptTimeoutError" });
      },
      now: () => NOW,
      undeliveredNotice: notice,
    });
    const outcome = (await g.verifyAndSettle(payment(), requirements)) as { ok: boolean; reason: string };
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe(
      "the settlement was not confirmed in time (WaitForTransactionReceiptTimeoutError); the result was not served " +
        `(transaction 0xtx). If it settled, it will be refunded to ${BUYER} from ${requirements.payTo}; status at /v1/refunds/0xtx.`,
    );
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ transaction: "0xtx", payer: BUYER, amount: "2000" }));
  });

  it("a notice that throws leaves the refusal as it was", async () => {
    const g = guardedSettler(
      { verifyAndSettle: vi.fn(async () => settled) },
      {
        rpcUrls: ["https://rpc"],
        nonces: { claim: async () => true },
        confirm: async () => undefined,
        now: () => NOW,
        undeliveredNotice: () => {
          throw new Error("boom");
        },
      },
    );
    expect(await g.verifyAndSettle(payment(), requirements)).toEqual({
      ok: false,
      reason: "the settlement transaction did not pay the treasury; the result was not served (transaction 0xtx)",
    });
  });

  it("a receipt that times out is not served either", async () => {
    const { g } = setup({
      confirm: async () => {
        throw Object.assign(new Error("timeout"), { name: "WaitForTransactionReceiptTimeoutError" });
      },
    });
    const outcome = await g.verifyAndSettle(payment(), requirements);
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { reason: string }).reason).toMatch(/not confirmed in time/);
  });

  it("refuses bad terms and replayed nonces before anything is settled", async () => {
    const a = setup();
    expect(await a.g.verifyAndSettle(payment({ to: BUYER }), requirements)).toEqual({
      ok: false,
      reason: "payee is not the treasury",
    });
    expect(a.inner.verifyAndSettle).not.toHaveBeenCalled();

    const b = setup({ claim: async () => false });
    expect(await b.g.verifyAndSettle(payment(), requirements)).toEqual({
      ok: false,
      reason: "this authorization was already used",
    });
    expect(b.inner.verifyAndSettle).not.toHaveBeenCalled();
  });

  it("fails closed when the nonce cannot be checked", async () => {
    const { g, inner } = setup({
      claim: async () => {
        throw new Error("D1 down");
      },
    });
    expect((await g.verifyAndSettle(payment(), requirements)).ok).toBe(false);
    expect(inner.verifyAndSettle).not.toHaveBeenCalled();
  });

  it("passes the settler's own refusal through", async () => {
    const { g } = setup({ inner: { verifyAndSettle: async () => ({ ok: false, reason: "insufficient_funds" }) } });
    expect(await g.verifyAndSettle(payment(), requirements)).toEqual({ ok: false, reason: "insufficient_funds" });
  });
});

describe("guardedSettler with a two-step settler (verify, then settle)", () => {
  const settled = { ok: true as const, payer: "", transaction: "0xtx", network: "eip155:8453", settledBy: "facilitator" as const };

  function twoStep(verifyOk: boolean) {
    const calls: string[] = [];
    const inner: SelfSettler = {
      verifyAndSettle: vi.fn(async () => settled),
      verify: vi.fn(async () => {
        calls.push("verify");
        return verifyOk ? { ok: true as const, payer: BUYER } : { ok: false as const, reason: "invalid_signature" };
      }),
      settle: vi.fn(async () => {
        calls.push("settle");
        return settled;
      }),
    };
    const claim = vi.fn<NonceStore["claim"]>(async () => {
      calls.push("claim");
      return true;
    });
    const g = guardedSettler(inner, {
      rpcUrls: ["https://rpc"],
      nonces: { claim },
      confirm: async () => ({ gasUsed: "1", effectiveGasPriceWei: "1" }),
      now: () => NOW,
    });
    return { g, inner, claim, calls };
  }

  it("a payload whose signature does not verify never claims a nonce or settles", async () => {
    const { g, claim, inner, calls } = twoStep(false);
    expect(await g.verifyAndSettle(payment(), requirements)).toEqual({ ok: false, reason: "invalid_signature" });
    expect(claim).not.toHaveBeenCalled();
    expect(inner.settle).not.toHaveBeenCalled();
    expect(calls).toEqual(["verify"]);
  });

  it("a valid one is verified, then claims its nonce, then settles, and keeps the verified payer", async () => {
    const { g, calls, inner } = twoStep(true);
    expect(await g.verifyAndSettle(payment(), requirements)).toMatchObject({ ok: true, payer: BUYER, transaction: "0xtx" });
    expect(calls).toEqual(["verify", "claim", "settle"]);
    expect(inner.verifyAndSettle).not.toHaveBeenCalled();
  });

  it("a replay of a valid one is refused after verify, before settle", async () => {
    const { g, claim, inner } = twoStep(true);
    claim.mockResolvedValue(false);
    expect(await g.verifyAndSettle(payment(), requirements)).toEqual({ ok: false, reason: "this authorization was already used" });
    expect(inner.settle).not.toHaveBeenCalled();
  });
});

// ---- the guard's own time limits (2026-12-14): it always answers inside the routes' 45 seconds ----

describe("guardedSettler, time limits", () => {
  const settledTx = { ok: true as const, payer: BUYER, transaction: "0xtx", network: "eip155:8453", settledBy: "facilitator" as const };

  /** A clock the test moves by hand, starting at NOW. */
  function clock() {
    let t = NOW.getTime();
    return { now: () => new Date(t), advance: (ms: number) => void (t += ms) };
  }

  it("a verify that has not answered by the cutoff is refused uncharged: no nonce, no settlement", async () => {
    const settle = vi.fn(async () => settledTx);
    const claim = vi.fn(async () => true);
    const g = guardedSettler(
      { verifyAndSettle: settle, verify: () => new Promise(() => undefined), settle },
      { rpcUrls: ["https://rpc"], nonces: { claim }, confirm: async () => undefined, now: () => NOW, settleCutoffMs: 20 },
    );
    expect(await g.verifyAndSettle(payment(), requirements)).toEqual({ ok: false, reason: NOT_IN_TIME });
    expect(claim).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });

  it("no settlement starts after the cutoff, however it got late", async () => {
    const c = clock();
    const settle = vi.fn(async () => settledTx);
    const onUnconfirmed = vi.fn();
    const g = guardedSettler(
      { verifyAndSettle: settle, verify: async () => ({ ok: true as const, payer: BUYER }), settle },
      {
        rpcUrls: ["https://rpc"],
        // The nonce database answered slowly: 16 s gone before the settlement would start.
        nonces: { claim: async () => (c.advance(16_000), true) },
        confirm: async () => undefined,
        now: c.now,
        onUnconfirmed,
      },
    );
    expect(await g.verifyAndSettle(payment(), requirements)).toEqual({ ok: false, reason: NOT_IN_TIME });
    expect(settle).not.toHaveBeenCalled();
    expect(onUnconfirmed).not.toHaveBeenCalled();
  });

  it("a slow settlement leaves the receipt wait only what remains of the budget", async () => {
    const c = clock();
    const confirm = vi.fn<ConfirmOnChain>(async () => ({ gasUsed: "1", effectiveGasPriceWei: "1" }));
    const g = guardedSettler(
      { verifyAndSettle: async () => (c.advance(12_000), settledTx) },
      { rpcUrls: ["https://rpc"], nonces: { claim: async () => true }, confirm, now: c.now },
    );
    expect(await g.verifyAndSettle(payment(), requirements)).toMatchObject({ ok: true });
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: GUARD_BUDGET_MS - 12_000 }));
  });

  it("the defaults fit inside the routes' 45 seconds", () => {
    expect(GUARD_BUDGET_MS).toBeLessThan(45_000);
  });
});

// ---- reading a settlement back from the chain (2026-12-07: two RPCs, a longer wait) ----

const USDC = BASE_MAINNET_USDC.asset;
const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
const word = (address: string) => `0x${"0".repeat(24)}${address.slice(2).toLowerCase()}`;

function receipt(over: { status?: "success" | "reverted"; to?: string; value?: bigint } = {}): ReceiptLike {
  return {
    status: over.status ?? "success",
    gasUsed: 86242n,
    effectiveGasPrice: 6000000n,
    logs: [
      {
        address: USDC,
        topics: [TRANSFER_TOPIC, word(BUYER), word(over.to ?? TREASURY)],
        data: `0x${(over.value ?? 2000n).toString(16).padStart(64, "0")}`,
      },
    ],
  };
}
const check = { transaction: "0xb85b", asset: USDC, from: BUYER, to: TREASURY, minValue: 2000n };
const notFound = async (): Promise<ReceiptLike> => Promise.reject(new Error("receipt not found"));

describe("checkSettlementOnce", () => {
  it("any one RPC that has the receipt decides: the payment of 7 Dec 2026 was there", async () => {
    const getReceipt: GetReceipt = async (url) => (url === "https://backup" ? receipt() : notFound());
    expect(await checkSettlementOnce(["https://main", "https://backup"], check, getReceipt)).toEqual({
      state: "paid",
      gasUsed: "86242",
      effectiveGasPriceWei: "6000000",
    });
  });

  it("no RPC has it yet: pending", async () => {
    expect(await checkSettlementOnce(["https://main", "https://backup"], check, notFound)).toEqual({ state: "pending" });
  });

  it("a failed transaction, a transfer to someone else, or too little is not a payment", async () => {
    for (const r of [receipt({ status: "reverted" }), receipt({ to: BUYER }), receipt({ value: 1999n })]) {
      expect(await checkSettlementOnce(["https://main"], check, async () => r)).toEqual({ state: "not-paid" });
    }
  });
});

describe("confirmWith", () => {
  const clockFrom = (times: number[]) => {
    let i = 0;
    return () => times[Math.min(i++, times.length - 1)] ?? 0;
  };

  it("keeps looking until the receipt appears", async () => {
    let calls = 0;
    const getReceipt: GetReceipt = async () => (++calls < 3 ? notFound() : receipt());
    const confirm = confirmWith(getReceipt, { timeoutMs: 30_000, pollMs: 1_000, sleep: async () => undefined });
    expect(await confirm({ rpcUrls: ["https://main"], ...check })).toEqual({ gasUsed: "86242", effectiveGasPriceWei: "6000000" });
    expect(calls).toBe(3);
  });

  it("gives up with ConfirmTimeoutError when the wait runs out", async () => {
    const confirm = confirmWith(notFound, {
      timeoutMs: 30_000,
      pollMs: 1_000,
      clock: clockFrom([0, 10_000, 29_500]),
      sleep: async () => undefined,
    });
    await expect(confirm({ rpcUrls: ["https://main"], ...check })).rejects.toBeInstanceOf(ConfirmTimeoutError);
  });

  it("a shorter wait asked by the caller wins, and still looks once", async () => {
    let calls = 0;
    const getReceipt: GetReceipt = async () => (++calls, notFound());
    const confirm = confirmWith(getReceipt, { timeoutMs: 30_000, pollMs: 1_000, clock: () => 0, sleep: async () => undefined });
    await expect(confirm({ rpcUrls: ["https://main"], ...check, timeoutMs: 0 })).rejects.toBeInstanceOf(ConfirmTimeoutError);
    expect(calls).toBe(1);
  });

  it("a transaction that did not pay ends the wait at once, unconfirmed", async () => {
    const confirm = confirmWith(async () => receipt({ to: BUYER }), { timeoutMs: 30_000, pollMs: 1_000, sleep: async () => undefined });
    expect(await confirm({ rpcUrls: ["https://main"], ...check })).toBeUndefined();
  });
});

describe("guardedSettler, an unconfirmed settlement", () => {
  const settledTx = { ok: true as const, payer: BUYER, transaction: "0xtx", network: "eip155:8453", settledBy: "facilitator" as const };

  it("hands the recorder everything it needs, and waits for it before answering", async () => {
    const seen: unknown[] = [];
    const g = guardedSettler(
      { verifyAndSettle: async () => settledTx },
      {
        rpcUrls: ["https://main", "https://backup"],
        nonces: { claim: async () => true },
        confirm: async () => {
          throw new ConfirmTimeoutError();
        },
        now: () => NOW,
        onUnconfirmed: async (detail) => {
          await new Promise((r) => setTimeout(r, 5));
          seen.push(detail);
        },
      },
    );
    const outcome = await g.verifyAndSettle(payment(), requirements);
    expect(outcome).toMatchObject({ ok: false });
    expect((outcome as { reason: string }).reason).toMatch(/ConfirmTimeoutError/);
    expect(seen).toEqual([
      {
        transaction: "0xtx",
        payer: BUYER,
        reason: "the settlement was not confirmed in time (ConfirmTimeoutError)",
        network: requirements.network,
        asset: requirements.asset,
        payTo: requirements.payTo,
        amount: requirements.amount,
      },
    ]);
  });

  it("a recorder that fails does not change the answer", async () => {
    const g = guardedSettler(
      { verifyAndSettle: async () => settledTx },
      {
        rpcUrls: ["https://main"],
        nonces: { claim: async () => true },
        confirm: async () => undefined,
        now: () => NOW,
        onUnconfirmed: async () => {
          throw new Error("database down");
        },
      },
    );
    expect(await g.verifyAndSettle(payment(), requirements)).toMatchObject({ ok: false });
  });
});
