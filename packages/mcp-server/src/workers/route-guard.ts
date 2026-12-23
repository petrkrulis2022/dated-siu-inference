import { createPublicClient, formatUnits, http, type Address } from "viem";
import { D } from "@touchstone/print";
import { REPORT_FROM } from "./weekly-report.js";

/**
 * The standard route's cost guard and cost log (owner's conditions, 2026-12-02).
 *
 * Guard: before a 402 offers the standard route, the cost of settling one payment is compared with
 * the route's lowest price. If it exceeds half, the option is left out of the 402 and the owner is
 * emailed (at most once a day). What one settlement costs us depends on who settles:
 *  - Coinbase's facilitator: its fee, $0 for the first 1,000 settlements a calendar month, then $0.001
 *    (docs.cdp.coinbase.com/x402, read 2026-12-02). Coinbase pays the gas.
 *  - this server's own gas key: gas price now × gas a payment measurably used (the median of the
 *    logged payments, or a stated assumption before there are any), at the current ETH price. In this
 *    mode the gas key's balance is also checked, and the owner emailed below $0.50.
 *
 * Log: every standard-route payment gets a settlement_costs row: gas used, its price, its cost in
 * wei and dollars, and the facilitator fee. The owner revisits the price after the first 20 real
 * payments. All amounts are decimal strings, never floats (CLAUDE.md invariant 4).
 */

export type StandardSettler = "cdp" | "self";

/** A new table in the settlement database; created by hand before deploy, as calls_daily was. */
export const SETTLEMENT_COSTS_SCHEMA = `CREATE TABLE IF NOT EXISTS settlement_costs (
  reference TEXT PRIMARY KEY,
  at TEXT NOT NULL,
  network TEXT NOT NULL,
  settled_by TEXT NOT NULL,
  gas_used TEXT,
  effective_gas_price_wei TEXT,
  gas_cost_wei TEXT,
  eth_usd TEXT,
  gas_cost_usd TEXT,
  fee_usd TEXT NOT NULL
);`;

/** Coinbase facilitator's monthly free allowance and fee after it, as published 2026-12-02. */
export const CDP_FREE_SETTLEMENTS_PER_MONTH = 1000;
export const CDP_FEE_USD = "0.001";

/** Gas one EIP-3009 USDC payment is assumed to use until real payments have been measured. */
export const ASSUMED_PAYMENT_GAS = 80_000n;

/** The share of the price a settlement may cost before the option is withdrawn. */
const GUARD_SHARE = new D("0.5");

/** The facilitator fee of the `n`-th settlement this calendar month (1-based). */
export function cdpFeeUsd(nthThisMonth: number): string {
  return nthThisMonth <= CDP_FREE_SETTLEMENTS_PER_MONTH ? "0" : CDP_FEE_USD;
}

/** Wei of ETH in dollars, as a decimal string. */
export function weiToUsd(wei: bigint, ethUsd: string): string {
  return new D(formatUnits(wei, 18)).mul(new D(ethUsd)).toFixed();
}

/** True when settling costs at most half the price. */
export function affordable(costUsd: string, priceUsd: string): boolean {
  return new D(costUsd).lte(new D(priceUsd).mul(GUARD_SHARE));
}

/** The calendar month's first instant (UTC), ISO-8601. */
export function monthStart(now: Date): string {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString();
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** ETH's dollar price from Coinbase's public spot price, or undefined. Best effort: never throws. */
export async function fetchEthUsd(doFetch: FetchLike = (i, init) => fetch(i, init)): Promise<string | undefined> {
  try {
    const r = await doFetch("https://api.coinbase.com/v2/prices/ETH-USD/spot");
    if (!r.ok) return undefined;
    const amount = ((await r.json()) as { data?: { amount?: unknown } }).data?.amount;
    return typeof amount === "string" && /^\d+(\.\d+)?$/.test(amount) ? amount : undefined;
  } catch {
    return undefined;
  }
}

interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      first<T>(): Promise<T | null>;
      all<T>(): Promise<{ results: T[] }>;
      run(): Promise<unknown>;
    };
  };
}

/** Facilitator settlements logged since the start of `now`'s month. */
async function facilitatorSettlementsThisMonth(db: D1Like, now: Date): Promise<number> {
  const row = await db
    .prepare("SELECT COUNT(*) AS n FROM settlements WHERE route = 'facilitator' AND at >= ?1")
    .bind(monthStart(now))
    .first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** The median gas of the logged payments settled by this server, or the assumption before any. */
async function measuredPaymentGas(db: D1Like | undefined): Promise<bigint> {
  if (!db) return ASSUMED_PAYMENT_GAS;
  try {
    const { results } = await db
      .prepare(
        "SELECT gas_used FROM settlement_costs WHERE gas_used IS NOT NULL ORDER BY at DESC LIMIT 25",
      )
      .bind()
      .all<{ gas_used: string }>();
    const gas = results.map((r) => BigInt(r.gas_used)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return gas.length === 0 ? ASSUMED_PAYMENT_GAS : (gas[Math.floor(gas.length / 2)] as bigint);
  } catch {
    return ASSUMED_PAYMENT_GAS;
  }
}

export interface AlertSink {
  /** Sends at most one email per `key` per UTC day. Never throws. */
  alert(key: string, subject: string, text: string): Promise<void>;
}

export interface RouteGuardDeps {
  settler: StandardSettler;
  /** The CAIP-2 network this guard decides for. */
  network?: string;
  /**
   * "cdp" mode: Coinbase's read-only /supported check (../cdp-facilitator.ts `cdpSupported`). Refused
   * credentials, or the network missing from its list, take the option out; an unreachable Coinbase
   * does not (a payment then fails at /verify, before any money moves).
   */
  credentials?: () => Promise<
    | { ok: true; exactOn: string[] }
    | { ok: false; reason: string; status?: number; locationBlocked?: boolean; excerpt?: string; ray?: string }
  >;
  /**
   * Where a run of credential refusals is remembered, shared by every isolate (kvRefusalLog) so that
   * one passing refusal is not an email and a lasting one is. Defaults to this guard's memory.
   */
  refusals?: RefusalLog;
  /** How long after a run's first refusal a later one confirms it (REFUSAL_CONFIRM_MS). */
  refusalConfirmMs?: number;
  /** The route's lowest price in dollars: the network's minimum (every paid tool costs at least that). */
  priceUsd: string;
  db?: D1Like;
  rpcUrl: string;
  /** This server's gas key address, in "self" mode. */
  gasKeyAddress?: Address;
  alerts: AlertSink;
  ethUsd?: () => Promise<string | undefined>;
  gasPriceWei?: (rpcUrl: string) => Promise<bigint>;
  balanceWei?: (rpcUrl: string, address: Address) => Promise<bigint>;
  now?: () => Date;
  /** How long one isolate reuses a decision. */
  ttlMs?: number;
}

/** The gas key balance below which the owner is emailed, in dollars. */
export const LOW_GAS_BALANCE_USD = "0.50";

/**
 * A credential refusal is emailed only when another one comes at least this long after the first of
 * its run: just under the guard's own 10-minute re-check, so an isolate's next check confirms it.
 * A single 403 (seen 2026-12-23 05:05 UTC, gone by the next checks, the key fine) is only logged.
 */
export const REFUSAL_CONFIRM_MS = 9 * 60_000;

/** A run of refusals older than this is stale: the next refusal starts a new run. */
export const REFUSAL_RUN_STALE_MS = 2 * 60 * 60_000;

/** When the current run of credential refusals began. Never throws. */
export interface RefusalLog {
  /** The run's first refusal (epoch ms), or undefined when none is recorded. */
  since(): Promise<number | undefined>;
  /** Records `at` as a new run's first refusal. */
  start(at: number): Promise<void>;
  /** Ends the run: Coinbase accepted our credentials. */
  clear(): Promise<void>;
}

/** One guard's own memory: the default, and enough for a single isolate. */
export function memoryRefusalLog(): RefusalLog {
  let first: number | undefined;
  return {
    since: async () => first,
    start: async (at) => {
      first = at;
    },
    clear: async () => {
      first = undefined;
    },
  };
}

interface KvWithDelete {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
  delete(key: string): Promise<void>;
}

/** The KV key every isolate's guard reads and writes for the run of refusals. */
export const REFUSAL_KV_KEY = "standard-route:cdp-refused-since";

/**
 * The run shared by every isolate in KV (writes reach other locations within about a minute, well
 * inside the 9-minute confirmation). An accepted check costs one read; it deletes only a recorded run.
 */
export function kvRefusalLog(kv: KvWithDelete): RefusalLog {
  return {
    async since() {
      try {
        const v = await kv.get(REFUSAL_KV_KEY);
        const at = v === null ? NaN : Number(v);
        return Number.isFinite(at) ? at : undefined;
      } catch {
        return undefined;
      }
    },
    async start(at) {
      try {
        await kv.put(REFUSAL_KV_KEY, String(at), { expirationTtl: REFUSAL_RUN_STALE_MS / 1000 });
      } catch {
        // unrecorded: the next refusal starts the run again, so the email comes one check later
      }
    },
    async clear() {
      try {
        if ((await kv.get(REFUSAL_KV_KEY)) !== null) await kv.delete(REFUSAL_KV_KEY);
      } catch {
        // the run then ends by its expiry
      }
    },
  };
}

const rpcGasPrice = async (rpcUrl: string) => createPublicClient({ transport: http(rpcUrl) }).getGasPrice();
const rpcBalance = async (rpcUrl: string, address: Address) =>
  createPublicClient({ transport: http(rpcUrl) }).getBalance({ address });

/**
 * The guard: `offered()` says whether the next 402 may offer the standard route. A guard that cannot
 * read what it needs keeps the option on (the route's price already covers the stated costs), except
 * that "self" mode with no ETH price withdraws it, since its cost then cannot be bounded.
 */
export function createRouteGuard(deps: RouteGuardDeps): { offered: () => Promise<boolean> } {
  const now = deps.now ?? (() => new Date());
  const ttl = deps.ttlMs ?? 10 * 60_000;
  const ethUsd = deps.ethUsd ?? (() => fetchEthUsd());
  const gasPrice = deps.gasPriceWei ?? rpcGasPrice;
  const balance = deps.balanceWei ?? rpcBalance;
  const refusals = deps.refusals ?? memoryRefusalLog();
  const confirmMs = deps.refusalConfirmMs ?? REFUSAL_CONFIRM_MS;
  let cached: { at: number; value: boolean } | undefined;

  async function decide(): Promise<boolean> {
    if (deps.settler === "cdp" && deps.credentials) {
      let check: Awaited<ReturnType<NonNullable<RouteGuardDeps["credentials"]>>> | undefined;
      try {
        check = await deps.credentials();
      } catch {
        check = undefined;
      }
      // Refused for where this isolate runs, not for our credentials: nothing for the owner to fix,
      // and a payment could not settle from here, so the route stays out of this isolate's 402s
      // (re-checked after the TTL). No alert.
      if (check && !check.ok && check.locationBlocked) {
        console.warn(`[standard-route] ${check.reason}; route not offered from this data centre`);
        return false;
      }
      // Refused credentials: the route is out of this isolate's 402s until its next check either way,
      // but only a refusal that lasts is emailed (REFUSAL_CONFIRM_MS); a single one is logged.
      if (check && !check.ok && (check.status === 401 || check.status === 403)) {
        const at = now().getTime();
        const evidence = [
          check.excerpt ? `Coinbase's reply began: "${check.excerpt}"` : undefined,
          check.ray ? `cf-ray ${check.ray}` : undefined,
        ].filter((s) => s !== undefined);
        console.warn(
          `[standard-route] ${[check.reason, ...evidence].join("; ")}; route not offered until the next check`,
        );
        const since = await refusals.since();
        if (since === undefined || at - since > REFUSAL_RUN_STALE_MS) {
          await refusals.start(at);
          return false;
        }
        if (at - since < confirmMs) return false;
        const minutes = Math.round((at - since) / 60_000);
        await deps.alerts.alert(
          "cdp-credentials",
          "Touchstone: Coinbase is still refusing the facilitator credentials",
          [
            `${check.reason}, on checks ${minutes} minutes apart (first ${new Date(since).toISOString()}, latest ${new Date(at).toISOString()}).` +
              (evidence.length > 0 ? `\n${evidence.join("; ")}.` : ""),
            "The standard x402 route is out of the 402 while this lasts. The server re-checks every 10 minutes and offers it again by itself as soon as Coinbase accepts; when it is back, a 402 lists \"USD Coin\" among its offers.",
            "If it stays out, check the key in the Coinbase Developer Platform portal and set CDP_API_KEY_ID and CDP_API_KEY_SECRET on touchstone-mcp again. Circle's Gateway route is unaffected.",
          ].join("\n\n"),
        );
        return false;
      }
      if (check?.ok) {
        await refusals.clear();
        if (deps.network && !check.exactOn.includes(deps.network)) {
          await deps.alerts.alert(
            "cdp-network",
            "Touchstone: Coinbase does not settle the standard route's network",
            `Coinbase's /supported does not list the exact scheme on ${deps.network}, so the standard x402 route is out of the 402. Circle's Gateway route is unaffected.`,
          );
          return false;
        }
        console.log(`[standard-route] Coinbase accepted our credentials; exact on ${deps.network ?? "?"} supported`);
      }
    }
    if (deps.settler === "cdp") {
      let n = CDP_FREE_SETTLEMENTS_PER_MONTH; // unreadable count: assume the paid tier
      if (deps.db) {
        try {
          n = await facilitatorSettlementsThisMonth(deps.db, now());
        } catch {
          // keep the conservative assumption
        }
      }
      const fee = cdpFeeUsd(n + 1);
      if (affordable(fee, deps.priceUsd)) return true;
      await deps.alerts.alert(
        "route-guard",
        "Touchstone: standard x402 route withdrawn (facilitator fee)",
        `The facilitator fee per payment ($${fee}) is more than half the standard route's $${deps.priceUsd} minimum, so the 402 no longer offers it. Circle's Gateway route is unaffected.`,
      );
      return false;
    }

    const price = await ethUsd();
    if (!price) return false;
    if (deps.gasKeyAddress) {
      try {
        const left = weiToUsd(await balance(deps.rpcUrl, deps.gasKeyAddress), price);
        if (new D(left).lt(new D(LOW_GAS_BALANCE_USD))) {
          await deps.alerts.alert(
            "gas-key-low",
            "Touchstone: the standard route's gas key is low",
            `The gas key ${deps.gasKeyAddress} holds about $${new D(left).toFixed(4)} of ETH on Base, below $${LOW_GAS_BALANCE_USD}. Top it up; it pays gas only and never holds USDC.`,
          );
        }
      } catch {
        // a balance we cannot read is not a reason to withdraw the route
      }
    }
    let cost: string;
    try {
      cost = weiToUsd((await gasPrice(deps.rpcUrl)) * (await measuredPaymentGas(deps.db)), price);
    } catch {
      return true;
    }
    if (affordable(cost, deps.priceUsd)) return true;
    await deps.alerts.alert(
      "route-guard",
      "Touchstone: standard x402 route withdrawn (gas spike)",
      `Settling one payment now costs about $${new D(cost).toFixed(6)} in gas, more than half the standard route's $${deps.priceUsd} minimum, so the 402 no longer offers it until gas falls. Circle's Gateway route is unaffected.`,
    );
    return false;
  }

  return {
    async offered() {
      const t = now().getTime();
      if (cached && t - cached.at < ttl) return cached.value;
      const value = await decide();
      cached = { at: t, value };
      return value;
    },
  };
}

export interface CostEntry {
  reference: string;
  network: string;
  settledBy: "facilitator" | "self";
  gasUsed?: string;
  effectiveGasPriceWei?: string;
}

/**
 * Writes the cost row for one standard-route payment. Never throws (callers pass it to waitUntil);
 * the price and the fee are what they were when the payment was logged.
 */
export async function logSettlementCost(
  db: D1Like | undefined,
  entry: CostEntry,
  options: { now?: Date; ethUsd?: () => Promise<string | undefined>; onError?: (err: unknown) => void } = {},
): Promise<void> {
  if (!db) return;
  const now = options.now ?? new Date();
  try {
    let fee = "0";
    if (entry.settledBy === "facilitator") {
      // The settlement row is written alongside this one, so the count may or may not include it yet;
      // counting this payment as the next one errs toward the paid tier.
      fee = cdpFeeUsd((await facilitatorSettlementsThisMonth(db, now)) + 1);
    }
    let gasCostWei: string | null = null;
    let ethUsd: string | null = null;
    let gasCostUsd: string | null = null;
    if (entry.gasUsed && entry.effectiveGasPriceWei) {
      const wei = BigInt(entry.gasUsed) * BigInt(entry.effectiveGasPriceWei);
      gasCostWei = wei.toString();
      ethUsd = (await (options.ethUsd ?? (() => fetchEthUsd()))()) ?? null;
      gasCostUsd = ethUsd ? weiToUsd(wei, ethUsd) : null;
    }
    await db
      .prepare(
        "INSERT OR IGNORE INTO settlement_costs (reference, at, network, settled_by, gas_used, effective_gas_price_wei, gas_cost_wei, eth_usd, gas_cost_usd, fee_usd) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
      )
      .bind(
        entry.reference,
        now.toISOString(),
        entry.network,
        entry.settledBy,
        entry.gasUsed ?? null,
        entry.effectiveGasPriceWei ?? null,
        gasCostWei,
        ethUsd,
        gasCostUsd,
        fee,
      )
      .run();
  } catch (err) {
    options.onError?.(err);
  }
}

interface EmailBinding {
  send(message: {
    to: string;
    from: { email: string; name: string };
    subject: string;
    text: string;
  }): Promise<{ messageId: string }>;
}

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

/** Alerts by the weekly report's email binding, at most once per key per UTC day (deduplicated in KV). */
export function emailAlerts(env: {
  REPORT_EMAIL?: EmailBinding;
  REPORT_TO?: string;
  kv?: KvLike;
  now?: () => Date;
}): AlertSink {
  const now = env.now ?? (() => new Date());
  return {
    async alert(key, subject, text) {
      console.warn(`[alert] ${subject}`);
      try {
        const dedupe = `alert:${key}:${now().toISOString().slice(0, 10)}`;
        if (env.kv && (await env.kv.get(dedupe))) return;
        if (!env.REPORT_EMAIL || !env.REPORT_TO) return;
        await env.REPORT_EMAIL.send({
          to: env.REPORT_TO,
          from: REPORT_FROM,
          subject,
          text,
        });
        await env.kv?.put(dedupe, "1", { expirationTtl: 2 * 24 * 60 * 60 });
      } catch {
        console.error("[alert] send failed");
      }
    },
  };
}
