import { describe, expect, it, vi } from "vitest";
import {
  checkAuthorizationTerms,
  d1NonceStore,
  guardedSettler,
  type ConfirmOnChain,
  type NonceStore,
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
      rpcUrl: "https://rpc",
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
      rpcUrl: "https://rpc",
      transaction: "0xtx",
      asset: requirements.asset,
      from: BUYER,
      to: requirements.payTo,
      minValue: 2000n,
    });
  });

  it("a settlement the chain does not confirm is not served, and the owner is told", async () => {
    const { g, onUnconfirmed } = setup({ confirm: async () => undefined });
    const outcome = await g.verifyAndSettle(payment(), requirements);
    expect(outcome.ok).toBe(false);
    expect(onUnconfirmed).toHaveBeenCalledWith(expect.objectContaining({ transaction: "0xtx" }));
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
      rpcUrl: "https://rpc",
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
