import { checkSettlementOnce, type ReceiptState, type SettlementCheck, type UnconfirmedSettlement } from "../payment-guards.js";
import { atomicToDecimal } from "../settlement-csv.js";
import type { AlertSink } from "./route-guard.js";

/**
 * Payments that settled but whose result was not served, because the payment could not be confirmed
 * in time (owner's go, 2026-12-07, after a buyer's 0.002 USDC landed at 00:45:23 UTC but was not seen
 * within the 15-second wait; the buyer got no result). Until then such a payment left no record: the
 * settlement log only holds served calls. Now each one is written here at once, re-checked on the chain
 * every 15 minutes, and the owner is emailed the verdict: paid without a result (refund?), or not paid.
 *
 * A row is never deleted. Its status moves unconfirmed → paid_not_delivered or not_paid, and a refund
 * the owner sends is recorded by hand as refunded, with its transaction. A new table, created by hand
 * before deploy, like the others in this database.
 */
export const UNDELIVERED_SCHEMA = `CREATE TABLE IF NOT EXISTS undelivered_settlements (
  tx TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  asset TEXT NOT NULL,
  payer TEXT NOT NULL,
  pay_to TEXT NOT NULL,
  amount TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('unconfirmed', 'paid_not_delivered', 'not_paid', 'refunded')),
  noticed_at TEXT NOT NULL,
  checked_at TEXT,
  refund_tx TEXT,
  note TEXT
);`;

/** The re-check runs every 15 minutes (wrangler.jsonc triggers). */
export const UNDELIVERED_RECHECK_CRON = "*/15 * * * *";

/** After this long with no receipt on any RPC, the payment is taken as never having happened. */
const GIVE_UP_AFTER_MS = 24 * 60 * 60 * 1000;
const RECHECK_BATCH = 50;

interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): {
      run(): Promise<unknown>;
      all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
    };
  };
}

/** Writes the record at once, as unconfirmed. A transaction already recorded is left as it is. */
export async function recordUndelivered(db: D1Like, s: UnconfirmedSettlement, now: Date): Promise<void> {
  await db
    .prepare(
      "INSERT INTO undelivered_settlements (tx, network, asset, payer, pay_to, amount, reason, status, noticed_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'unconfirmed', ?8) ON CONFLICT(tx) DO NOTHING",
    )
    .bind(
      s.transaction.toLowerCase(),
      s.network,
      s.asset,
      s.payer,
      s.payTo,
      s.amount,
      s.reason,
      now.toISOString(),
    )
    .run();
}

/** A payment the paywall cleared after the route had already answered (./paywall-deadline.ts). */
export interface LatePayment {
  /** The settlement's transaction (Circle's Gateway gives its own transfer id instead). */
  transaction: string;
  payer: string;
  network: string;
  asset: string;
  payTo: string;
  /** The amount the buyer signed for, in the asset's smallest unit. */
  amount: string;
}

/** The reason kept with such a record (private: the refund lookup does not show it). */
export const LATE_PAYMENT_REASON =
  "the payment cleared after the route's 45-second limit had answered the buyer; the result was not served";

/**
 * Writes a late payment as paid_not_delivered at once (2026-12-14): the paywall itself saw it settle,
 * so there is nothing to re-check, only a refund to send. A transaction already recorded is left as it is.
 */
export async function recordLatePayment(db: D1Like, late: LatePayment, now: Date): Promise<void> {
  const at = now.toISOString();
  await db
    .prepare(
      "INSERT INTO undelivered_settlements (tx, network, asset, payer, pay_to, amount, reason, status, noticed_at, checked_at) " +
        "VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'paid_not_delivered', ?8, ?8) ON CONFLICT(tx) DO NOTHING",
    )
    .bind(
      late.transaction.toLowerCase(),
      late.network,
      late.asset,
      late.payer,
      late.payTo,
      late.amount,
      LATE_PAYMENT_REASON,
      at,
    )
    .run();
}

/** Records a late payment and emails the owner that a refund is due. Never throws. */
export function latePaymentRecorder(
  db: D1Like | undefined,
  alerts: AlertSink,
  now: () => Date = () => new Date(),
): (late: LatePayment) => Promise<void> {
  return async (late) => {
    let recorded = false;
    if (db) {
      try {
        await recordLatePayment(db, late, now());
        recorded = true;
      } catch {
        console.error(`[undelivered] could not record the late payment ${late.transaction}`);
      }
    }
    await alerts.alert(
      `undelivered-paid-${late.transaction.toLowerCase()}`,
      "Touchstone: a buyer paid without a result",
      `A payment cleared after the route's 45-second limit had already answered the buyer, so the result was not served: ` +
        `${usdc(late.amount)} from ${late.payer} to ${late.payTo} on ${late.network}, transaction ${late.transaction}. ` +
        (recorded
          ? `It is recorded in undelivered_settlements as paid_not_delivered. To refund, send ${usdc(late.amount)} to ${late.payer} ` +
            `on the same network, then record the refund: UPDATE undelivered_settlements SET status = 'refunded', ` +
            `refund_tx = '<refund transaction>' WHERE tx = '${late.transaction.toLowerCase()}'.`
          : `It could NOT be recorded in undelivered_settlements; a refund of ${usdc(late.amount)} to ${late.payer} is due.`),
    );
  };
}

interface UnconfirmedRow {
  tx: string;
  network: string;
  asset: string;
  payer: string;
  pay_to: string;
  amount: string;
  noticed_at: string;
}

export interface RecheckResult {
  checked: number;
  paidNotDelivered: string[];
  notPaid: string[];
  stillPending: number;
}

/** USDC amounts in the alert, in dollars (the standard route's asset has 6 decimals). */
const usdc = (amount: string) => {
  try {
    return `${atomicToDecimal(amount, 6).replace(/\.?0+$/, "")} USDC`;
  } catch {
    return `${amount} (smallest units)`;
  }
};

/** Looks at every unconfirmed record again and emails the verdict. Never throws. */
export async function recheckUndelivered(
  db: D1Like,
  rpcUrlsFor: (network: string) => readonly string[],
  alerts: AlertSink,
  now: Date = new Date(),
  check: (rpcUrls: readonly string[], c: SettlementCheck) => Promise<ReceiptState> = checkSettlementOnce,
): Promise<RecheckResult> {
  const result: RecheckResult = { checked: 0, paidNotDelivered: [], notPaid: [], stillPending: 0 };
  let rows: UnconfirmedRow[];
  try {
    rows = (
      await db
        .prepare(
          `SELECT tx, network, asset, payer, pay_to, amount, noticed_at FROM undelivered_settlements WHERE status = 'unconfirmed' ORDER BY noticed_at LIMIT ${RECHECK_BATCH}`,
        )
        .bind()
        .all<UnconfirmedRow>()
    ).results;
  } catch {
    console.error("undelivered: the settlement database could not be read");
    return result;
  }

  for (const row of rows) {
    result.checked++;
    const urls = rpcUrlsFor(row.network);
    let state: ReceiptState;
    try {
      state =
        urls.length === 0
          ? { state: "pending" }
          : await check(urls, {
              transaction: row.tx,
              asset: row.asset,
              from: row.payer,
              to: row.pay_to,
              minValue: BigInt(row.amount),
            });
    } catch {
      state = { state: "pending" };
    }
    const at = now.toISOString();
    try {
      if (state.state === "paid") {
        await db
          .prepare("UPDATE undelivered_settlements SET status = 'paid_not_delivered', checked_at = ?2 WHERE tx = ?1")
          .bind(row.tx, at)
          .run();
        result.paidNotDelivered.push(row.tx);
        await alerts.alert(
          `undelivered-paid-${row.tx}`,
          "Touchstone: a buyer paid without a result",
          `Confirmed on chain: ${usdc(row.amount)} from ${row.payer} reached the treasury in transaction ${row.tx}, ` +
            `but the result was not served (noticed ${row.noticed_at}). It is recorded in undelivered_settlements as ` +
            `paid_not_delivered. To refund, send ${usdc(row.amount)} to ${row.payer} on the same network, then record ` +
            `the refund: UPDATE undelivered_settlements SET status = 'refunded', refund_tx = '<refund transaction>' WHERE tx = '${row.tx}'.`,
        );
      } else if (state.state === "not-paid") {
        await db
          .prepare("UPDATE undelivered_settlements SET status = 'not_paid', checked_at = ?2, note = ?3 WHERE tx = ?1")
          .bind(row.tx, at, "the transaction failed or did not pay the treasury")
          .run();
        result.notPaid.push(row.tx);
        await alerts.alert(
          `undelivered-notpaid-${row.tx}`,
          "Touchstone: an unconfirmed payment did not pay",
          `Transaction ${row.tx} (noticed ${row.noticed_at}) failed or did not pay the treasury: no money moved, nothing to refund.`,
        );
      } else if (now.getTime() - Date.parse(row.noticed_at) > GIVE_UP_AFTER_MS) {
        await db
          .prepare("UPDATE undelivered_settlements SET status = 'not_paid', checked_at = ?2, note = ?3 WHERE tx = ?1")
          .bind(row.tx, at, "no receipt on any RPC after 24 hours")
          .run();
        result.notPaid.push(row.tx);
        await alerts.alert(
          `undelivered-notpaid-${row.tx}`,
          "Touchstone: an unconfirmed payment did not pay",
          `No RPC has a receipt for transaction ${row.tx} 24 hours after it was noticed (${row.noticed_at}): it is taken as never mined, nothing to refund. Check it on Basescan to be sure.`,
        );
      } else {
        await db.prepare("UPDATE undelivered_settlements SET checked_at = ?2 WHERE tx = ?1").bind(row.tx, at).run();
        result.stillPending++;
      }
    } catch {
      console.error(`undelivered: could not update ${row.tx}`);
    }
  }
  if (result.checked > 0) {
    console.log(
      `undelivered: checked ${result.checked}; paid without a result ${result.paidNotDelivered.length}, not paid ${result.notPaid.length}, still pending ${result.stillPending}`,
    );
  }
  return result;
}
