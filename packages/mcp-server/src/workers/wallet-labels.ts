/**
 * Whose payments are traction. Touchstone's own wallets paying the paid tools (the test buyer, the
 * demo and lab agents) are "internal"; wallets funded by Touchstone's own allowances or bounties
 * once the agent campaign starts are "campaign": real agents, but not organic demand, so they are
 * reported separately, never dropped. Everything else is "organic".
 *
 * The label always comes from the PAYING wallet, never the payee: the treasury receives every
 * payment, so excluding on it would exclude all revenue. The settlement log records the buyer's own
 * address for Gateway payments (checked on the 2026-11-26 mainnet calls), lowercased, and the
 * checksummed address for self-settled ones, so every comparison here is case-insensitive.
 *
 * This list is the one source: walletLabelsSyncSql() copies it into D1's wallet_labels table, which
 * the settlements_classified view reads for ad-hoc queries. Rule: any new wallet Touchstone controls
 * goes on this list before its first use. Foundry's public test account is deliberately absent:
 * anyone holds its key.
 */

/**
 * - internal: our own wallets.
 * - campaign: wallets funded by our own allowances or bounties.
 * - verifier: a third-party service that pays once to check a paid route delivers (owner's rule,
 *   2026-12-03). Given only when the client names itself as a checker in its agent string or a
 *   published bot page, recorded in the note. Its payments are never sales: reported on their own
 *   line, "paid delivery checks".
 * - confirmed: a real outside buyer, given only when the owner confirms one. Until then a wallet
 *   off this list is "unlabelled" (stored as 'organic' by the view), never a sale.
 */
export type WalletLabel = "internal" | "campaign" | "verifier" | "confirmed";
export type TrafficClass = WalletLabel | "organic";

export interface LabelledWallet {
  address: string;
  label: WalletLabel;
  note: string;
  /** The date the wallet went on this list. */
  since: string;
}

/**
 * The treasury: payTo on every network since 2026-11-26. A dedicated hot wallet in MetaMask, used for
 * nothing else, until it holds more than $100 in total; then it moves to a hardware wallet (owner's
 * decision, 2026-11-28; src/treasury/treasury-total.ts raises the alert).
 */
export const TREASURY_ADDRESS = "0xB514882859f43DbF3df664C899D707f649E0CF4A";

export const WALLET_LABELS: readonly LabelledWallet[] = [
  {
    address: "0x22e2F3427FfBf5d453649824C7bfCB6c8F12d743",
    label: "internal",
    note: "test buyer (MCP_BUYER): mainnet and testnet payment tests",
    since: "2026-11-26",
  },
  {
    address: TREASURY_ADDRESS,
    label: "internal",
    note: "treasury, payTo on every network since 2026-11-26; a dedicated hot wallet in MetaMask until it holds over $100",
    since: "2026-11-26",
  },
  {
    address: "0x470571461B28C371E2D38766505E572350f43B75",
    label: "internal",
    note: "previous treasury (October testnet payments)",
    since: "2026-11-26",
  },
  {
    address: "0xD7CA8219C8AfA07b455Ab7e004FC5381B3727B1e",
    label: "internal",
    note: "testnet deployer, escrow fee treasury, old seller and demo buyer",
    since: "2026-11-26",
  },
  {
    address: "0x284ff2F8605Ff8AFeDa6959B856Bb7E6d48f845a",
    label: "internal",
    note: "print publisher",
    since: "2026-11-26",
  },
  {
    address: "0xf1c6F71F7AB35a8BeDBe0e38c389e56C58DFaa04",
    label: "internal",
    note: "anchor relayer: pays gas to post prints on Base and Arc mainnet",
    since: "2026-11-28",
  },
  {
    address: "0x4806FaC1AEECb4Ff14330104bC27Af2d0a364bC1",
    label: "internal",
    note: "spare print publisher key (mainnet), kept for a later rotation; holds no funds",
    since: "2026-11-28",
  },
  {
    address: "0x9778A011F40704E2cDc3b22c3b2484Ce110EC472",
    label: "internal",
    note: "anchor admin: can only replace the print publisher on the V2 attestation contracts",
    since: "2026-11-28",
  },
  {
    address: "0xCb8aAFb794B52AB421550257aC95fBd7d415dd5D",
    label: "internal",
    note: "Kite settler (pays Kite gas)",
    since: "2026-11-26",
  },
  {
    address: "0xc9c7b38C0942914fC8EA12063BC92dcd3b581670",
    label: "verifier",
    note: "vet402 observatory: agent string 'vet402-observatory-l1/1.0 (+https://vet402.com/observatory/methodology)' names itself an observatory; paid one convert call on 3 Dec 2026 12:02 UTC (Cloudflare record). A paid delivery check, not a sale.",
    since: "2026-12-04",
  },
  {
    address: "0xA1d1C0cf717402ff3651aA4873CcF96410B01978",
    label: "verifier",
    note: "SettledScout: agent string 'SettledScout/0.1 (+https://settled.tools/bot; pays once, records delivery)' names itself a pay-once delivery checker; paid one convert call on 3 Dec 2026 19:17 UTC (Cloudflare record). A paid delivery check, not a sale.",
    since: "2026-12-04",
  },
  {
    address: "0xbEee12b73446388f849CD21BBE17871121341d00",
    label: "internal",
    note: "AgentCash test wallet: our own standard-x402 payment tests (funded $0.05 by the owner, 2026-12-02)",
    since: "2026-12-02",
  },
  {
    address: "0xDD4C2b4f0B5385E73Ca5F6D2cf77a4d57159661a",
    label: "internal",
    note: "Base gas key for the standard route's self-settle fallback: gas only, never holds USDC",
    since: "2026-12-02",
  },
  {
    address: "0x5a26f55FA55D17C8E7B9277Bd41AD1Ba1C04ceA3",
    label: "internal",
    note: "demo seller A",
    since: "2026-11-26",
  },
  {
    address: "0xd31d342fcD1297738553B876e926Bd2c869a38f9",
    label: "internal",
    note: "demo seller B",
    since: "2026-11-26",
  },
  {
    address: "0x6313E6CA15F751D64C16BA72bC71dBAF35eBaE54",
    label: "internal",
    note: "lab agent ISSUER-A (Gate Market testbed)",
    since: "2026-11-26",
  },
  {
    address: "0xD4BeCD22D3CEE01b1B388C065C1Fdd1F967EE776",
    label: "internal",
    note: "lab agent ISSUER-B (Gate Market testbed)",
    since: "2026-11-26",
  },
  {
    address: "0x8Bf6De67D0B9705520Cdf5a348f5763e2175F363",
    label: "internal",
    note: "lab agent ORCHESTRATOR (Gate Market testbed)",
    since: "2026-11-26",
  },
  {
    address: "0xee18C8bdB822Dcaf988Af2E09141D3e6Ea80e560",
    label: "internal",
    note: "lab agent WORKER-CODE (Gate Market testbed)",
    since: "2026-11-26",
  },
  {
    address: "0x2cd53E449F6cF45c51f600e167b4D2630128c8F3",
    label: "internal",
    note: "lab agent WORKER-EXTRACT (Gate Market testbed)",
    since: "2026-11-26",
  },
  {
    address: "0xf1B22259b355434a3b84A381Ef5c8d96Eb6C1614",
    label: "internal",
    note: "lab agent HEDGER (Gate Market testbed)",
    since: "2026-11-26",
  },
];

/** The traffic class of a payment, from its paying wallet alone. */
export function labelForPayer(
  payer: string,
  labels: readonly LabelledWallet[] = WALLET_LABELS,
): TrafficClass {
  const p = payer.toLowerCase();
  return labels.find((w) => w.address.toLowerCase() === p)?.label ?? "organic";
}

export interface PaymentRow {
  payer: string;
  network: string;
  /** atomic units, as the settlement log stores them */
  amount: string;
}

export interface TrafficTotals {
  payments: number;
  /** atomic units summed per network, as decimal strings (no floats) */
  amountByNetwork: Record<string, string>;
}

/** Payments and amounts per traffic class: organic, internal and campaign, each reported on its own. */
export function trafficSummary(
  rows: readonly PaymentRow[],
  labels: readonly LabelledWallet[] = WALLET_LABELS,
): Record<TrafficClass, TrafficTotals> {
  const sums: Record<TrafficClass, { payments: number; amounts: Map<string, bigint> }> = {
    organic: { payments: 0, amounts: new Map() },
    internal: { payments: 0, amounts: new Map() },
    campaign: { payments: 0, amounts: new Map() },
    verifier: { payments: 0, amounts: new Map() },
    confirmed: { payments: 0, amounts: new Map() },
  };
  for (const row of rows) {
    const s = sums[labelForPayer(row.payer, labels)];
    s.payments++;
    s.amounts.set(row.network, (s.amounts.get(row.network) ?? 0n) + BigInt(row.amount || "0"));
  }
  const out = (s: (typeof sums)[TrafficClass]): TrafficTotals => ({
    payments: s.payments,
    amountByNetwork: Object.fromEntries([...s.amounts].map(([n, a]) => [n, a.toString()])),
  });
  return {
    organic: out(sums.organic),
    internal: out(sums.internal),
    campaign: out(sums.campaign),
    verifier: out(sums.verifier),
    confirmed: out(sums.confirmed),
  };
}

/** D1: the label table and a view that classifies every settlement by its payer. */
/** Each payment with its payer's traffic class; ad-hoc queries and the CSV export read it. */
export const SETTLEMENTS_CLASSIFIED_VIEW = `CREATE VIEW settlements_classified AS
  SELECT s.*, COALESCE((SELECT w.label FROM wallet_labels w WHERE w.address = lower(s.payer)), 'organic') AS traffic
  FROM settlements s;`;

export const WALLET_LABELS_SCHEMA = `CREATE TABLE IF NOT EXISTS wallet_labels (
  address TEXT PRIMARY KEY,
  label TEXT NOT NULL CHECK (label IN ('internal', 'campaign', 'verifier', 'confirmed')),
  note TEXT NOT NULL,
  since TEXT NOT NULL
);
${SETTLEMENTS_CLASSIFIED_VIEW.replace("CREATE VIEW ", "CREATE VIEW IF NOT EXISTS ")}`;

/**
 * The one-time migration (owner's go, 2026-12-03) that widens the live table's CHECK to the four
 * labels. SQLite cannot alter a CHECK, so the table is rebuilt with every row kept, and the view,
 * which reads it, is recreated. Applied by hand, once, before the next label sync.
 */
export const WALLET_LABELS_V2_MIGRATION = `CREATE TABLE wallet_labels_v2 (
  address TEXT PRIMARY KEY,
  label TEXT NOT NULL CHECK (label IN ('internal', 'campaign', 'verifier', 'confirmed')),
  note TEXT NOT NULL,
  since TEXT NOT NULL
);
INSERT INTO wallet_labels_v2 (address, label, note, since) SELECT address, label, note, since FROM wallet_labels;
DROP VIEW IF EXISTS settlements_classified;
DROP TABLE wallet_labels;
ALTER TABLE wallet_labels_v2 RENAME TO wallet_labels;
${SETTLEMENTS_CLASSIFIED_VIEW}`;

const sqlString = (v: string) => `'${v.replace(/'/g, "''")}'`;

/** Replaces D1's wallet_labels contents with `labels` (addresses lowercased). */
export function walletLabelsSyncSql(labels: readonly LabelledWallet[] = WALLET_LABELS): string {
  const rows = labels.map(
    (w) =>
      `INSERT INTO wallet_labels (address, label, note, since) VALUES (${sqlString(w.address.toLowerCase())}, ${sqlString(w.label)}, ${sqlString(w.note)}, ${sqlString(w.since)});`,
  );
  return ["DELETE FROM wallet_labels;", ...rows].join("\n");
}
