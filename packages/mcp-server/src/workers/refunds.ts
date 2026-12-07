import type { UnconfirmedSettlement } from "../payment-guards.js";
import { atomicToDecimal } from "../settlement-csv.js";

/**
 * Telling a buyer what happens to a payment that settled without its result (owner's go, 2026-12-07,
 * after the 7 Dec payment whose buyer got nothing and could not have known a refund was coming).
 *
 * Two parts. The failed reply itself names the payment's transaction, the refund that follows if it
 * settled, and where to look (refundNotice): the buyer is connected at that moment and at no other. And a
 * free public lookup, GET /v1/refunds/<transaction> or GET /v1/refunds?payer=<address>, reads the
 * payment server's undelivered_settlements table (./undelivered.ts) and says where each such payment
 * stands, with the refund's own transaction once it is sent. A plain USDC transfer carries no message,
 * so this lookup is what ties a refund to the payment it returns.
 *
 * Read-only: two constant SELECTs, bound parameters only. It shows nothing the chain does not already
 * show (transactions, addresses, amounts); the table's reason and note columns stay private.
 * Refunds themselves are sent by hand from the treasury, the address the buyer paid.
 */

/** The lookup's REST path (./rest.ts). */
export const REFUNDS_PATH = "/v1/refunds";

const TRANSACTION = /^0x[0-9a-fA-F]{64}$/;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

export const isTransactionHash = (value: string): boolean => TRANSACTION.test(value);
export const isAddress = (value: string): boolean => ADDRESS.test(value);

/** The sentences added to the failed reply: the refund that follows, and where its status is. */
export function refundNotice(
  origin: string,
  d: Pick<UnconfirmedSettlement, "transaction" | "payer" | "payTo">,
): string {
  return (
    `If it settled, it will be refunded in full to the paying address ${d.payer}, sent from ${d.payTo}, ` +
    `the address it paid. Its status: GET ${origin}${REFUNDS_PATH}/${d.transaction.toLowerCase()}. ` +
    `A new payment for this call is a separate purchase.`
  );
}

export type RefundStatus = "unconfirmed" | "paid_not_delivered" | "not_paid" | "refunded";

/** What each status means, in the words the lookup answers with. */
export const STATUS_MEANING: Record<RefundStatus, string> = {
  unconfirmed: "Not yet confirmed on the chain; it is checked again every 15 minutes.",
  paid_not_delivered:
    "The payment settled but its result was not served; a full refund to the paying address is due.",
  not_paid: "The payment never settled: nothing was taken and nothing is owed.",
  refunded: "Refunded in full to the paying address; refund_transaction is the refund.",
};

/** One payment as the lookup shows it. */
export interface RefundRecord {
  transaction: string;
  network: string;
  payer: string;
  paid_to: string;
  /** The amount paid, in USDC's smallest unit (6 decimals). */
  amount: string;
  /** The same amount in USDC. */
  usdc: string;
  status: RefundStatus;
  meaning: string;
  /** When the server noticed the payment was not confirmed (UTC). */
  noticed_at: string;
  /** The refund's transaction, once sent. */
  refund_transaction: string | null;
}

const COLUMNS = "tx, network, payer, pay_to, amount, status, noticed_at, refund_tx";
export const REFUND_BY_TRANSACTION_SQL = `SELECT ${COLUMNS} FROM undelivered_settlements WHERE tx = ?1`;
export const REFUNDS_BY_PAYER_SQL = `SELECT ${COLUMNS} FROM undelivered_settlements WHERE lower(payer) = ?1 ORDER BY noticed_at DESC LIMIT 20`;

interface Row {
  tx: unknown;
  network: unknown;
  payer: unknown;
  pay_to: unknown;
  amount: unknown;
  status: unknown;
  noticed_at: unknown;
  refund_tx: unknown;
}

interface D1Like {
  prepare(sql: string): {
    bind(...values: unknown[]): { all<T = Record<string, unknown>>(): Promise<{ results: T[] }> };
  };
}

function usdcOf(amount: string): string {
  try {
    return atomicToDecimal(amount, 6).replace(/\.?0+$/, "") || "0";
  } catch {
    return amount;
  }
}

export function toRefundRecord(r: Row): RefundRecord {
  const status = (
    Object.hasOwn(STATUS_MEANING, String(r.status)) ? r.status : "unconfirmed"
  ) as RefundStatus;
  const amount = String(r.amount ?? "");
  return {
    transaction: String(r.tx ?? ""),
    network: String(r.network ?? ""),
    payer: String(r.payer ?? ""),
    paid_to: String(r.pay_to ?? ""),
    amount,
    usdc: usdcOf(amount),
    status,
    meaning: STATUS_MEANING[status],
    noticed_at: String(r.noticed_at ?? ""),
    refund_transaction:
      r.refund_tx === null || r.refund_tx === undefined ? null : String(r.refund_tx),
  };
}

/** The lookup the REST routes use; built over the settlements database by the Worker. */
export interface RefundLookup {
  byTransaction(transaction: string): Promise<RefundRecord | undefined>;
  byPayer(payer: string): Promise<RefundRecord[]>;
}

export function d1RefundLookup(db: D1Like): RefundLookup {
  return {
    async byTransaction(transaction) {
      const { results } = await db
        .prepare(REFUND_BY_TRANSACTION_SQL)
        .bind(transaction.toLowerCase())
        .all<Row>();
      const row = results[0];
      return row ? toRefundRecord(row) : undefined;
    },
    async byPayer(payer) {
      const { results } = await db
        .prepare(REFUNDS_BY_PAYER_SQL)
        .bind(payer.toLowerCase())
        .all<Row>();
      return results.map(toRefundRecord);
    },
  };
}

/** The answer when nothing is recorded: a payment that was served is never listed here. */
export const NOT_LISTED =
  "No payment with this transaction is recorded as settled without its result. " +
  "A payment whose result was served is not listed here.";
