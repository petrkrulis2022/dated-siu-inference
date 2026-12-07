/**
 * The Payments tab's figures: every paid call in the settlement log (a Cloudflare D1 database the paid
 * tools write on each payment), summed exactly and split by who paid, which listing brought them, tool,
 * network and day. Pure and free of Node and Worker APIs: the function behind /api/payments
 * (worker/index.ts) reads the rows and hands them here, and the tests run it on plain arrays.
 *
 * Amounts are the atomic units each payment carried, as decimal strings, summed as BigInt and shown
 * with every decimal place: no floats anywhere (CLAUDE.md invariant 4). A payment on a network this
 * table does not know, or with an amount that is not a whole number, is left out of every sum and
 * counted in `skipped`, so the figures are never quietly wrong.
 */

export interface PaymentRow {
  id: number;
  at: string;
  tool: string;
  network: string;
  route: string;
  /** atomic units of the paid token, as a decimal string */
  amount: string;
  payer: string;
  reference: string;
  batch_tx: string | null;
  /** internal | campaign | organic: the payer's class (the settlements_classified view) */
  traffic: string;
  /** the listing that brought the call (?via=); null for payments from before tracking began */
  via: string | null;
}

export interface NetworkFacts {
  chain: string;
  mainnet: boolean;
  /** the token the payment was made in */
  asset: string;
  decimals: number;
}

/**
 * Every network payments have arrived on. A copy of the server's own table (mcp-server's
 * settlement-csv.ts), pinned to it by payment-networks.test.ts; the Worker cannot import that package.
 */
export const PAYMENT_NETWORKS: readonly (readonly [string, NetworkFacts])[] = [
  ["eip155:8453", { chain: "Base", mainnet: true, asset: "USDC", decimals: 6 }],
  ["eip155:5042", { chain: "Arc", mainnet: true, asset: "USDC", decimals: 6 }],
  ["eip155:84532", { chain: "Base Sepolia", mainnet: false, asset: "USDC", decimals: 6 }],
  ["eip155:5042002", { chain: "Arc Testnet", mainnet: false, asset: "USDC", decimals: 6 }],
  ["eip155:2368", { chain: "KiteAI Testnet", mainnet: false, asset: "PYUSD", decimals: 18 }],
  ["eip155:2366", { chain: "KiteAI Mainnet", mainnet: true, asset: "USDC.e", decimals: 6 }],
];
const NETWORK_FACTS = new Map(PAYMENT_NETWORKS);

/** The most rows one report reads. Today's log has a few dozen; a longer one is flagged, not hidden. */
export const PAYMENTS_ROW_LIMIT = 5000;

/** The one query the Payments tab runs. A constant, with no input from the request. One row more than
 * the limit is asked for, to tell a log that is exactly full from one that is longer. */
export const PAYMENTS_SQL =
  "SELECT id, at, tool, network, route, amount, payer, reference, batch_tx, traffic, via " +
  `FROM settlements_classified ORDER BY at DESC, id DESC LIMIT ${PAYMENTS_ROW_LIMIT + 1}`;

/**
 * Payments that settled without their result being served (2026-12-07; the payment server's
 * undelivered_settlements table, packages/mcp-server/src/workers/undelivered.ts). A second constant
 * SELECT, read best-effort: a database without the table shows none.
 */
export const UNDELIVERED_SQL =
  "SELECT tx, network, payer, amount, status, noticed_at, refund_tx FROM undelivered_settlements " +
  "ORDER BY noticed_at DESC LIMIT 100";

export interface UndeliveredRow {
  tx: unknown;
  network: unknown;
  payer: unknown;
  amount: unknown;
  status: unknown;
  noticed_at: unknown;
  refund_tx: unknown;
}

export interface UndeliveredLine {
  tx: string;
  network: string;
  payer: string;
  /** USDC, from the amount in smallest units (6 decimals on the standard route). */
  usdc: string;
  /** unconfirmed (being re-checked), paid_not_delivered, not_paid or refunded. */
  status: string;
  noticedAt: string;
  refundTx: string | null;
}

export function summariseUndelivered(rows: readonly UndeliveredRow[]): UndeliveredLine[] {
  return rows.map((r) => ({
    tx: String(r.tx ?? ""),
    network: String(r.network ?? ""),
    payer: String(r.payer ?? ""),
    usdc: atomicToDecimal(String(r.amount ?? ""), MICRO) ?? String(r.amount ?? ""),
    status: String(r.status ?? ""),
    noticedAt: String(r.noticed_at ?? ""),
    refundTx: r.refund_tx === null || r.refund_tx === undefined ? null : String(r.refund_tx),
  }));
}

export interface Group {
  key: string;
  label: string;
  calls: number;
  /** USDC, six decimals, exact */
  usdc: string;
}

export interface PaymentLine {
  id: number;
  at: string;
  tool: string;
  chain: string;
  network: string;
  mainnet: boolean;
  asset: string;
  /** exact, with every decimal place */
  amount: string;
  amountAtomic: string;
  payer: string;
  traffic: string;
  via: string | null;
  reference: string;
  /** How the payment settled: gateway-batched (Circle), facilitator (Coinbase) or self-settled. */
  route: string;
  /** The payer's class as the tab shows it: internal, campaign, sale or unlabelled (see classOf). */
  class: PaymentClass;
  /** The chain transaction that moved the money: the batch for a Gateway payment, else the payment's own. */
  tx: string | null;
}

/**
 * The owner's rule (2026-12-02): a payment from a wallet not on wallet_labels shows as "unlabelled",
 * never as "sale", until the owner confirms it. Confirming a buyer gives its wallet the label
 * "confirmed" (wallet_labels' CHECK allows only internal and campaign today, so the first
 * confirmation also widens that constraint). Only "confirmed" reads as "sale".
 */
/** "verifier": a third-party pay-once delivery check (owner's rule, 2026-12-03), reported as "paid delivery checks", never a sale. */
export type PaymentClass = "internal" | "campaign" | "verifier" | "sale" | "unlabelled";

export function classOf(traffic: string): PaymentClass {
  if (traffic === "internal" || traffic === "campaign" || traffic === "verifier") return traffic;
  if (traffic === "confirmed") return "sale";
  return "unlabelled";
}

const TX_HASH = /^0x[0-9a-fA-F]{64}$/;

/** A Gateway payment's chain transaction is its batch (filled in by the daily reconciliation); the others carry theirs. */
export function txOf(route: string, reference: string, batchTx: string | null): string | null {
  if (route === "gateway-batched") return batchTx && TX_HASH.test(batchTx) ? batchTx : null;
  return TX_HASH.test(reference) ? reference : null;
}

export interface PaymentsReport {
  generatedAt: string;
  rowsRead: number;
  /** true when the log has more rows than were read: the totals are then partial */
  truncated: boolean;
  skipped: { unknownNetwork: number; badAmount: number; networks: string[] };
  mainnet: {
    calls: number;
    usdc: string;
    firstAt: string | null;
    lastAt: string | null;
    byTraffic: Group[];
    byVia: Group[];
    byTool: Group[];
    byNetwork: Group[];
    byDay: Group[];
  };
  testnet: {
    calls: number;
    byNetwork: { network: string; chain: string; asset: string; calls: number; amount: string }[];
  };
  latest: PaymentLine[];
  /** Payments that settled without a result, newest first. */
  undelivered: UndeliveredLine[];
}

const LATEST_LINES = 100;
const DAYS = 30;
const MICRO = 6;
const BEFORE_TRACKING = "(before tracking)";
const TRAFFIC_ORDER = ["sale", "unlabelled", "verifier", "campaign", "internal"];

/** "1000" at 6 decimals -> "0.001000". Undefined unless `atomic` is a whole number of atomic units. */
export function atomicToDecimal(atomic: string, decimals: number): string | undefined {
  if (!/^(0|[1-9]\d*)$/.test(atomic)) return undefined;
  if (decimals === 0) return atomic;
  const padded = atomic.padStart(decimals + 1, "0");
  return `${padded.slice(0, -decimals)}.${padded.slice(-decimals)}`;
}

/** An atomic amount at `decimals` as USDC micro-units (six decimals), cut down if it has more places. */
function toMicro(atomic: bigint, decimals: number): bigint {
  return decimals >= MICRO ? atomic / 10n ** BigInt(decimals - MICRO) : atomic * 10n ** BigInt(MICRO - decimals);
}

const microToUsdc = (micro: bigint): string => atomicToDecimal(micro.toString(), MICRO)!;

class Tally {
  private readonly map = new Map<string, { label: string; calls: number; micro: bigint }>();
  add(key: string, label: string, micro: bigint): void {
    const g = this.map.get(key) ?? { label, calls: 0, micro: 0n };
    g.calls += 1;
    g.micro += micro;
    this.map.set(key, g);
  }
  groups(order?: readonly string[]): Group[] {
    const out = [...this.map.entries()].map(([key, g]) => ({ key, label: g.label, calls: g.calls, usdc: microToUsdc(g.micro), micro: g.micro }));
    out.sort((a, b) => {
      if (order) {
        const ia = order.indexOf(a.key), ib = order.indexOf(b.key);
        if (ia !== ib) return (ia < 0 ? order.length : ia) - (ib < 0 ? order.length : ib);
      }
      return b.calls - a.calls || a.key.localeCompare(b.key);
    });
    return out.map(({ key, label, calls, usdc }) => ({ key, label, calls, usdc }));
  }
}

/** A listing tag as the tab shows it: no ?via= tag reads "untagged", not "direct" (owner, 2026-12-03). */
export function viaLabel(via: string | null): string {
  if (via === null || via === "") return BEFORE_TRACKING;
  return via === "direct" ? "untagged" : via;
}

function dayKey(iso: string): string {
  return new Date(iso).toISOString().slice(0, 10);
}

export function summarisePayments(
  rows: readonly PaymentRow[],
  now: Date = new Date(),
  undeliveredRows: readonly UndeliveredRow[] = [],
): PaymentsReport {
  const truncated = rows.length > PAYMENTS_ROW_LIMIT;
  const read = truncated ? rows.slice(0, PAYMENTS_ROW_LIMIT) : rows;

  const skipped = { unknownNetwork: 0, badAmount: 0, networks: [] as string[] };
  const traffic = new Tally(), via = new Tally(), tool = new Tally(), network = new Tally(), day = new Tally();
  const testnet = new Map<string, { chain: string; asset: string; calls: number; atomic: bigint; decimals: number }>();
  const lines: PaymentLine[] = [];
  let mainnetCalls = 0, mainnetMicro = 0n;
  let firstAt: string | null = null, lastAt: string | null = null;

  for (const r of read) {
    const facts = NETWORK_FACTS.get(r.network);
    if (!facts) {
      skipped.unknownNetwork += 1;
      if (!skipped.networks.includes(r.network)) skipped.networks.push(r.network);
      continue;
    }
    const decimal = atomicToDecimal(r.amount, facts.decimals);
    if (decimal === undefined) {
      skipped.badAmount += 1;
      continue;
    }
    const atomic = BigInt(r.amount);
    lines.push({
      id: r.id, at: r.at, tool: r.tool, chain: facts.chain, network: r.network, mainnet: facts.mainnet, asset: facts.asset,
      amount: decimal, amountAtomic: r.amount, payer: r.payer, traffic: r.traffic, via: r.via === null ? null : viaLabel(r.via), reference: r.reference,
      route: r.route, class: classOf(r.traffic), tx: txOf(r.route, r.reference, r.batch_tx),
    });
    if (facts.mainnet) {
      const micro = toMicro(atomic, facts.decimals);
      mainnetCalls += 1;
      mainnetMicro += micro;
      const cls = classOf(r.traffic);
      traffic.add(cls, cls, micro);
      const listing = viaLabel(r.via);
      via.add(listing, listing, micro);
      tool.add(r.tool, r.tool, micro);
      network.add(r.network, facts.chain, micro);
      day.add(dayKey(r.at), dayKey(r.at), micro);
      if (firstAt === null || r.at < firstAt) firstAt = r.at;
      if (lastAt === null || r.at > lastAt) lastAt = r.at;
    } else {
      const t = testnet.get(r.network) ?? { chain: facts.chain, asset: facts.asset, calls: 0, atomic: 0n, decimals: facts.decimals };
      t.calls += 1;
      t.atomic += atomic;
      testnet.set(r.network, t);
    }
  }

  // The last 30 UTC days, oldest first, quiet days included as zero.
  const dayTotals = new Map(day.groups().map((g) => [g.key, g]));
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const byDay: Group[] = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    const key = new Date(today - i * 86_400_000).toISOString().slice(0, 10);
    byDay.push(dayTotals.get(key) ?? { key, label: key, calls: 0, usdc: microToUsdc(0n) });
  }

  lines.sort((a, b) => (a.at === b.at ? b.id - a.id : a.at < b.at ? 1 : -1));

  return {
    generatedAt: now.toISOString(),
    rowsRead: read.length,
    truncated,
    skipped,
    mainnet: {
      calls: mainnetCalls,
      usdc: microToUsdc(mainnetMicro),
      firstAt,
      lastAt,
      byTraffic: traffic.groups(TRAFFIC_ORDER),
      byVia: via.groups(),
      byTool: tool.groups(),
      byNetwork: network.groups(),
      byDay,
    },
    testnet: {
      calls: [...testnet.values()].reduce((n, t) => n + t.calls, 0),
      byNetwork: [...testnet.entries()].map(([net, t]) => ({
        network: net, chain: t.chain, asset: t.asset, calls: t.calls, amount: atomicToDecimal(t.atomic.toString(), t.decimals)!,
      })),
    },
    latest: lines.slice(0, LATEST_LINES),
    undelivered: summariseUndelivered(undeliveredRows),
  };
}
