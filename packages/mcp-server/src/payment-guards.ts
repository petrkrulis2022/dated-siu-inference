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

/** Reads a settlement back from the chain (3). Throws, or returns undefined, when it is not a confirmed payment. */
export type ConfirmOnChain = (check: {
  rpcUrl: string;
  transaction: string;
  asset: string;
  from: string;
  to: string;
  minValue: bigint;
}) => Promise<Confirmation | undefined>;

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/** How long to wait for the settlement's receipt: inside the routes' 25-second paywall limit. */
const CONFIRM_TIMEOUT_MS = 15_000;

export const confirmOverRpc: ConfirmOnChain = async ({ rpcUrl, transaction, asset, from, to, minValue }) => {
  const client = createPublicClient({ transport: http(rpcUrl) });
  const receipt = await client.waitForTransactionReceipt({
    hash: transaction as Hash,
    timeout: CONFIRM_TIMEOUT_MS,
    pollingInterval: 1_000,
    retryCount: 8,
  });
  if (receipt.status !== "success") return undefined;
  const logs = parseEventLogs({ abi: [TRANSFER], logs: receipt.logs });
  const paid = logs.some(
    (l) =>
      getAddress(l.address) === getAddress(asset) &&
      getAddress(l.args.from) === getAddress(from) &&
      getAddress(l.args.to) === getAddress(to) &&
      l.args.value >= minValue,
  );
  if (!paid) return undefined;
  return {
    gasUsed: receipt.gasUsed.toString(),
    effectiveGasPriceWei: receipt.effectiveGasPrice.toString(),
  };
};

export interface GuardOptions {
  rpcUrl: string;
  nonces: NonceStore;
  confirm?: ConfirmOnChain;
  now?: () => Date;
  /** Told when a settlement went out but could not be confirmed: money may have moved without a result. */
  onUnconfirmed?: (detail: { transaction: string; payer: string; reason: string }) => void;
}

/** Wraps any settler with checks 1–3. */
export function guardedSettler(inner: SelfSettler, opts: GuardOptions): SelfSettler {
  const confirm = opts.confirm ?? confirmOverRpc;
  const now = opts.now ?? (() => new Date());
  return {
    async verifyAndSettle(payload, requirements): Promise<SettleOutcome> {
      const refused = checkAuthorizationTerms(payload, requirements, now());
      if (refused) return { ok: false, reason: refused };
      const a = authorizationOf(payload) as Authorization;

      // Two-step settlers: the free /verify first, so only a validly signed payment claims a nonce.
      const twoStep = inner.verify && inner.settle ? { verify: inner.verify, settle: inner.settle } : undefined;
      let verifiedPayer: string | undefined;
      if (twoStep) {
        const verified = await twoStep.verify(payload, requirements);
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
          rpcUrl: opts.rpcUrl,
          transaction: outcome.transaction,
          asset: requirements.asset,
          from: a.from,
          to: requirements.payTo,
          minValue: BigInt(requirements.amount),
        });
      } catch (err) {
        reason = `the settlement was not confirmed in time (${err instanceof Error ? err.name : "error"})`;
      }
      if (!confirmed) {
        opts.onUnconfirmed?.({ transaction: outcome.transaction, payer: outcome.payer, reason });
        return { ok: false, reason: `${reason}; the result was not served (transaction ${outcome.transaction})` };
      }
      return { ...outcome, unconfirmed: false, ...confirmed };
    },
  };
}
