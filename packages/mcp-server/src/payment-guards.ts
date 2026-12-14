import { createPublicClient, getAddress, http, parseAbiItem, parseEventLogs, type Hash } from "viem";
import type { ExactRequirements, PaymentPayload, SelfSettler, SettleOutcome } from "./self-settled.js";

/**
 * The checks every standard-route payment passes before its result is served (owner's conditions,
 * 2026-12-02), whoever settles it (Coinbase's facilitator or this server's own gas key):
 *
 *  1. Terms, from the buyer's signed authorization itself: paid to the treasury, at least the route
 *     price, valid now, and expiring within the 402's timeout. (Chain and token were already matched
 *     against the server's own requirements by ./self-settled.ts `sameTerms`; the signature binds
 *     them through the EIP-712 domain, which the settler verifies.)
 *  2. The authorization's nonce has never been seen before (a D1 table with the nonce as key, so a
 *     replayed or concurrently resubmitted payment is refused before anything settles). When the
 *     settler offers verify and settle apart, the nonce is claimed only after the signature
 *     verifies (owner's follow-up, 2026-12-02): a forged or unsigned payload never writes a row.
 *  3. Settlement, then the receipt read back from the chain: status success, and a USDC Transfer from
 *     the payer to the treasury of at least the price in that transaction. Only then is the result
 *     served. An unpaid result is never served.
 */

interface Authorization {
  from: string;
  to: string;
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: string;
}

/** The EIP-3009 authorization inside an exact-scheme payload, or undefined if it isn't one. */
export function authorizationOf(payload: PaymentPayload): Authorization | undefined {
  const inner = (payload as { payload?: { authorization?: Record<string, unknown> } }).payload;
  const a = inner?.authorization;
  if (!a) return undefined;
  const fields = ["from", "to", "value", "validAfter", "validBefore", "nonce"] as const;
  if (!fields.every((f) => typeof a[f] === "string" || typeof a[f] === "number" || typeof a[f] === "bigint")) {
    return undefined;
  }
  return Object.fromEntries(fields.map((f) => [f, String(a[f])])) as unknown as Authorization;
}

/** Clock skew allowed between the buyer's clock and ours, in seconds. */
const SKEW_S = 60n;

/** The terms check (1). Returns the reason to refuse, or undefined when the terms are ours. */
export function checkAuthorizationTerms(
  payload: PaymentPayload,
  requirements: ExactRequirements,
  now: Date,
): string | undefined {
  const a = authorizationOf(payload);
  if (!a) return "not an EIP-3009 authorization";
  let value: bigint, validAfter: bigint, validBefore: bigint;
  try {
    value = BigInt(a.value);
    validAfter = BigInt(a.validAfter);
    validBefore = BigInt(a.validBefore);
    getAddress(a.from);
    getAddress(a.to);
  } catch {
    return "malformed authorization";
  }
  if (getAddress(a.to) !== getAddress(requirements.payTo)) return "payee is not the treasury";
  if (value < BigInt(requirements.amount)) return "authorized value is below the price";
  const t = BigInt(Math.floor(now.getTime() / 1000));
  if (validAfter > t + SKEW_S) return "authorization is not valid yet";
  if (validBefore <= t) return "authorization has expired";
  if (validBefore > t + BigInt(requirements.maxTimeoutSeconds) + SKEW_S) {
    return "authorization outlives the 402's timeout";
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(a.nonce)) return "malformed nonce";
  return undefined;
}

/** Remembers every authorization nonce taken (2). `claim` is true only the first time. */
export interface NonceStore {
  claim(key: { network: string; asset: string; from: string; nonce: string }): Promise<boolean>;
}

/** A new table in the settlement database; created by hand before deploy, as calls_daily was. */
export const PAYMENT_NONCES_SCHEMA = `CREATE TABLE IF NOT EXISTS payment_nonces (
  network TEXT NOT NULL,
  asset TEXT NOT NULL,
  payer TEXT NOT NULL,
  nonce TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (network, asset, payer, nonce)
);`;

interface D1Like {
  prepare(sql: string): { bind(...values: unknown[]): { run(): Promise<{ meta?: { changes?: number } }> } };
}

/**
 * The D1 nonce store. An insert that changes no row means the nonce was already taken. A database
 * error refuses the payment (fail closed): without the check, a replay could be served twice.
 */
export function d1NonceStore(db: D1Like, now: () => Date = () => new Date()): NonceStore {
  return {
    async claim({ network, asset, from, nonce }) {
      const result = await db
        .prepare(
          "INSERT INTO payment_nonces (network, asset, payer, nonce, at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT DO NOTHING",
        )
        .bind(network, asset.toLowerCase(), from.toLowerCase(), nonce.toLowerCase(), now().toISOString())
        .run();
      return (result.meta?.changes ?? 0) === 1;
    },
  };
}

export interface Confirmation {
  gasUsed: string;
  effectiveGasPriceWei: string;
}

/** What a settlement's transaction says about the payment. */
export interface SettlementCheck {
  transaction: string;
  asset: string;
  from: string;
  to: string;
  minValue: bigint;
}

/** Reads a settlement back from the chain (3). Throws, or returns undefined, when it is not a confirmed payment. */
export type ConfirmOnChain = (
  check: SettlementCheck & {
    /** Every RPC to ask, in parallel; the first that has the receipt decides (2026-12-07). */
    rpcUrls: readonly string[];
    /** The longest this wait may take, when that is shorter than the confirmer's own (2026-12-14). */
    timeoutMs?: number;
  },
) => Promise<Confirmation | undefined>;

/** One look at the chain: the receipt paid the treasury, the transaction failed or paid someone else, or no RPC has it yet. */
export type ReceiptState =
  | ({ state: "paid" } & Confirmation)
  | { state: "not-paid" }
  | { state: "pending" };

/** The parts of a receipt the checks read (viem's TransactionReceipt has them). */
export interface ReceiptLike {
  status: "success" | "reverted";
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  logs: readonly { address: string; topics: readonly string[]; data: string }[];
}

/** Fetches a receipt from one RPC; rejects when that RPC does not have it (yet) or fails. */
export type GetReceipt = (rpcUrl: string, transaction: string) => Promise<ReceiptLike>;

const viemGetReceipt: GetReceipt = async (rpcUrl, transaction) => {
  const client = createPublicClient({ transport: http(rpcUrl, { timeout: 5_000, retryCount: 0 }) });
  return (await client.getTransactionReceipt({ hash: transaction as Hash })) as unknown as ReceiptLike;
};

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/**
 * One look at a settlement on every RPC at once (2026-12-07): until then a single public RPC was
 * polled, and on 2026-12-07 a payment that had landed was not seen within the wait, so a buyer paid
 * without a result. Any one RPC that has the receipt decides.
 */
export async function checkSettlementOnce(
  rpcUrls: readonly string[],
  check: SettlementCheck,
  getReceipt: GetReceipt = viemGetReceipt,
): Promise<ReceiptState> {
  let receipt: ReceiptLike;
  try {
    receipt = await Promise.any(rpcUrls.map((url) => getReceipt(url, check.transaction)));
  } catch {
    return { state: "pending" };
  }
  if (receipt.status !== "success") return { state: "not-paid" };
  const logs = parseEventLogs({ abi: [TRANSFER], logs: receipt.logs as never });
  const paid = logs.some(
    (l) =>
      getAddress(l.address) === getAddress(check.asset) &&
      getAddress(l.args.from) === getAddress(check.from) &&
      getAddress(l.args.to) === getAddress(check.to) &&
      l.args.value >= check.minValue,
  );
  if (!paid) return { state: "not-paid" };
  return {
    state: "paid",
    gasUsed: receipt.gasUsed.toString(),
    effectiveGasPriceWei: receipt.effectiveGasPrice.toString(),
  };
}

/** The confirmation ran out of time with no RPC having the receipt. */
export class ConfirmTimeoutError extends Error {
  override name = "ConfirmTimeoutError";
  constructor() {
    super("no RPC had the settlement's receipt within the wait");
  }
}

/**
 * How long to wait for the settlement's receipt (2026-12-07: 15 s was too short once). The guard
 * shortens it when its verify and settle took long (GUARD_BUDGET_MS below).
 */
export const CONFIRM_TIMEOUT_MS = 30_000;

/**
 * The guard's own time limits (2026-12-14), so it always answers inside the routes' 45-second
 * paywall limit (./workers/paywall-deadline.ts). Until then a slow verify or settle could push the
 * receipt wait past that limit: the route answered "nothing was delivered" while the settlement went
 * on, and whether the buyer's money moved was never recorded.
 *
 * - SETTLE_CUTOFF_MS: nothing that moves money starts later than this after the guard began. A verify
 *   that has not answered by then, or a settlement that would start after it, is refused uncharged.
 * - GUARD_BUDGET_MS: the receipt wait ends this long after the guard began (CONFIRM_TIMEOUT_MS at
 *   most), which leaves time inside the 45 seconds to record and report a settlement it could not
 *   confirm. A settle call that itself outlasts the routes' limit is handled there.
 */
export const SETTLE_CUTOFF_MS = 15_000;
export const GUARD_BUDGET_MS = 38_000;

const TIMED_OUT = Symbol("timed out");

/** The work's result, or TIMED_OUT when it has not answered within `ms`. The work itself is not stopped. */
async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const CONFIRM_POLL_MS = 1_000;

/** A ConfirmOnChain that polls every RPC once a second until the receipt is seen or the wait runs out. */
export function confirmWith(
  getReceipt: GetReceipt,
  timing: { timeoutMs: number; pollMs: number; clock?: () => number; sleep?: (ms: number) => Promise<void> },
): ConfirmOnChain {
  const clock = timing.clock ?? (() => Date.now());
  const sleep = timing.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  return async ({ rpcUrls, timeoutMs, ...check }) => {
    // At least one look, however little time is left.
    const deadline = clock() + Math.max(0, Math.min(timing.timeoutMs, timeoutMs ?? timing.timeoutMs));
    for (;;) {
      const r = await checkSettlementOnce(rpcUrls, check, getReceipt);
      if (r.state === "paid") return { gasUsed: r.gasUsed, effectiveGasPriceWei: r.effectiveGasPriceWei };
      if (r.state === "not-paid") return undefined;
      if (clock() + timing.pollMs >= deadline) throw new ConfirmTimeoutError();
      await sleep(timing.pollMs);
    }
  };
}

export const confirmOverRpc: ConfirmOnChain = confirmWith(viemGetReceipt, {
  timeoutMs: CONFIRM_TIMEOUT_MS,
  pollMs: CONFIRM_POLL_MS,
});

/** What the guard knows about a settlement it could not confirm: enough to record it and look again later. */
export interface UnconfirmedSettlement {
  transaction: string;
  payer: string;
  reason: string;
  network: string;
  asset: string;
  payTo: string;
  /** The amount the 402 asked, in the asset's smallest unit. */
  amount: string;
}

export interface GuardOptions {
  /** RPCs to read the settlement back from, asked in parallel. */
  rpcUrls: readonly string[];
  nonces: NonceStore;
  confirm?: ConfirmOnChain;
  now?: () => Date;
  /**
   * Told when a settlement went out but could not be confirmed: money may have moved without a result.
   * Awaited before the reply, so its record and alert are not lost when the response ends; it must not throw.
   */
  onUnconfirmed?: (detail: UnconfirmedSettlement) => void | Promise<void>;
  /**
   * Added to the refusal of an unconfirmed settlement: what the buyer should expect (a refund if it
   * settled) and where to look (./workers/refunds.ts). The buyer is connected now and at no other time.
   */
  undeliveredNotice?: (detail: UnconfirmedSettlement) => string;
  /** No settlement starts later than this after the guard began (default SETTLE_CUTOFF_MS). */
  settleCutoffMs?: number;
  /** The receipt wait ends this long after the guard began (default GUARD_BUDGET_MS). */
  budgetMs?: number;
}

/** The refusal when the payment could not be taken in time: said only before anything was settled. */
export const NOT_IN_TIME = "the payment could not be completed in time; nothing was charged";

/** Wraps any settler with checks 1–3. */
export function guardedSettler(inner: SelfSettler, opts: GuardOptions): SelfSettler {
  const confirm = opts.confirm ?? confirmOverRpc;
  const now = opts.now ?? (() => new Date());
  const settleCutoffMs = opts.settleCutoffMs ?? SETTLE_CUTOFF_MS;
  const budgetMs = opts.budgetMs ?? GUARD_BUDGET_MS;
  return {
    async verifyAndSettle(payload, requirements): Promise<SettleOutcome> {
      const started = now().getTime();
      const elapsed = () => now().getTime() - started;
      const refused = checkAuthorizationTerms(payload, requirements, now());
      if (refused) return { ok: false, reason: refused };
      const a = authorizationOf(payload) as Authorization;

      // Two-step settlers: the free /verify first, so only a validly signed payment claims a nonce.
      // It moves nothing, so one that has not answered by the cutoff is simply left behind.
      const twoStep = inner.verify && inner.settle ? { verify: inner.verify, settle: inner.settle } : undefined;
      let verifiedPayer: string | undefined;
      if (twoStep) {
        const verified = await within(twoStep.verify(payload, requirements), settleCutoffMs - elapsed());
        if (verified === TIMED_OUT) return { ok: false, reason: NOT_IN_TIME };
        if (!verified.ok) return verified;
        verifiedPayer = verified.payer;
      }

      let fresh: boolean;
      try {
        fresh = await opts.nonces.claim({
          network: requirements.network,
          asset: requirements.asset,
          from: a.from,
          nonce: a.nonce,
        });
      } catch {
        return { ok: false, reason: "payment could not be checked just now; nothing was charged" };
      }
      if (!fresh) return { ok: false, reason: "this authorization was already used" };

      // Too late to settle and still confirm and answer within the routes' limit: refused uncharged.
      // The nonce stays taken; the buyer's next payment is signed afresh.
      if (elapsed() > settleCutoffMs) return { ok: false, reason: NOT_IN_TIME };

      const settled = twoStep
        ? await twoStep.settle(payload, requirements)
        : await inner.verifyAndSettle(payload, requirements);
      const outcome =
        settled.ok && !settled.payer && verifiedPayer ? { ...settled, payer: verifiedPayer } : settled;
      if (!outcome.ok) return outcome;

      let confirmed: Confirmation | undefined;
      let reason = "the settlement transaction did not pay the treasury";
      try {
        confirmed = await confirm({
          rpcUrls: opts.rpcUrls,
          transaction: outcome.transaction,
          asset: requirements.asset,
          from: a.from,
          to: requirements.payTo,
          minValue: BigInt(requirements.amount),
          timeoutMs: budgetMs - elapsed(),
        });
      } catch (err) {
        reason = `the settlement was not confirmed in time (${err instanceof Error ? err.name : "error"})`;
      }
      if (!confirmed) {
        const detail: UnconfirmedSettlement = {
          transaction: outcome.transaction,
          payer: outcome.payer || a.from,
          reason,
          network: requirements.network,
          asset: requirements.asset,
          payTo: requirements.payTo,
          amount: requirements.amount,
        };
        try {
          await opts.onUnconfirmed?.(detail);
        } catch {
          // Recording and alerting are best-effort; the refusal below stands either way.
        }
        let notice: string;
        try {
          notice = opts.undeliveredNotice?.(detail) ?? "";
        } catch {
          notice = ""; // the notice is a courtesy; the refusal stands without it
        }
        const refusal = `${reason}; the result was not served (transaction ${outcome.transaction})`;
        return { ok: false, reason: notice ? `${refusal}. ${notice}` : refusal };
      }
      return { ...outcome, unconfirmed: false, ...confirmed };
    },
  };
}
