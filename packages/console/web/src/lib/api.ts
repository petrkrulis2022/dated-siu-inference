import type { PaymentsReport } from "../../../server/lib/payments.js";
import type { EventsStatus } from "../../../server/indexer/events-status.js";
export interface ConfigResponse {
  chainName: string;
  chainId: number;
  explorerBaseUrl: string;
  escrowAddress: string;
  attestationAddress: string;
  /** From .github/workflows/publish-print.yml's PUBLISH_SPEND_CEILING_USD Variable, mirrored
   * into data/registry/pipeline-config.json on every successful automated publish. Null before
   * the first automated run has ever succeeded. */
  spendCeilingUsd: string | null;
  /** Written by the static build (scripts/build-static-api.ts); absent from the local dev server. */
  eventsStatus?: EventsStatus;
}

export interface PrintVerification {
  schemaValid: boolean;
  signatureSelfConsistent: boolean;
  onChainPublisher: string | null;
  recoveredSigner: string | null;
  matchesOnChainPublisher: boolean;
  anchored: boolean;
  postedAtUnix: string | null;
  verified: boolean;
  error?: string;
}

export interface PrintRow {
  print_id: string;
  date: string;
  /** Stays "provisional" forever on the print's own signed body, by design — see `final`. */
  status: "provisional" | "final";
  /** docs/methodology.md §7: whether a signed reconciliation record exists for this print_id —
   * this, not `status`, is what "final" actually means. */
  final: boolean;
  dated_siu: string;
  weights_source: "equal" | "routed-market-share";
  methodology_version: string;
  cost_of_production_usd: string;
  /** docs/methodology.md's revision policy: a fact disclosed after publication that doesn't
   * change dated_siu. Count only here — the full text is in PrintDetailResponse.print. */
  correction_notes_count: number;
  anchor_tx_hash: string | null;
  anchor_status: string;
  verification: PrintVerification;
}

export interface PrintDetailResponse {
  print: Record<string, unknown>;
  verification: PrintVerification;
}

export interface QuotedInfo {
  siu: string;
  model: string;
  printId: string;
}

export interface EscrowLifecycle {
  quoteHash: string;
  buyer: string;
  seller: string;
  settler: string;
  maxAmount: string;
  status: "open" | "settled" | "expired";
  openedAt: string;
  openedTx: string;
  expiryUnix: string;
  actualAmount?: string;
  feeAmount?: string;
  sellerReceived?: string;
  buyerRefund?: string;
  receiptRef?: string;
  settledAt?: string;
  settledTx?: string;
  expiredAt?: string;
  expiredTx?: string;
  quote: QuotedInfo | null;
}

export interface ActivityAggregates {
  totalUsdcSettledMinorUnits: string;
  totalSiuTransacted: string;
  byBuyer: Record<string, { count: number; volumeMinorUnits: string }>;
  bySeller: Record<string, { count: number; volumeMinorUnits: string }>;
}

export interface ActivityResponse {
  lifecycles: EscrowLifecycle[];
  aggregates: ActivityAggregates;
}

export interface QuotedVsPaidRow {
  quoteHash: string;
  seller: string;
  buyer: string;
  amountQuotedUsd: string;
  amountPaidUsd: string;
  matched: boolean;
  settledAt: string;
  settledTx: string;
}

export interface QuotedVsPaidResponse {
  rows: QuotedVsPaidRow[];
  unknownQuoteCount: number;
}

export interface ModelsResponse {
  rateHistory: Record<
    string,
    {
      date: string;
      print_id: string;
      usd_per_siu: string | null;
      spread_to_index: string | null;
      siu_per_usd: string | null;
      excluded_reason: string | null;
    }[]
  >;
  gateHistory: Record<string, { print_id: string; task_class: string; passed: boolean }[]>;
}

export interface HealthResponse {
  latestPrint: { print_id: string; date: string } | null;
  gateFailuresInLatestPrint: { print_id: string; model_id: string; reason: string }[];
  subsidisedModels: {
    model_id: string;
    price_in_usd_per_1m: string;
    price_out_usd_per_1m: string;
  }[];
  priceSnapshotIsStale: boolean;
  priceSnapshotTimestamp: string | null;
  unanchoredPrints: { print_id: string; date: string; chain: string; chainLabel: string; anchorStatus: string }[];
  anchorChains: {
    chain: string;
    chainLabel: string;
    anchoredCount: number;
    firstAnchored: string | null;
    latestAnchored: string | null;
    missingCount: number;
  }[];
  staleProvisionalPrints: { print_id: string; date: string; daysSincePublished: number }[];
  reconciledPrintCount: number;
  reconciliationWindowDays: number;
  gasBalances: {
    chain: string;
    chainLabel: string;
    mainnet: boolean;
    role: string;
    address: string;
    symbol: string;
    /** Decimal string; null when the chain could not be read at build time. */
    balance: string | null;
    minBalance: string | null;
    low: boolean;
    note: string;
  }[];
}

async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(`/api${path}`);
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error((body as { error?: string }).error ?? `${res.status} ${res.statusText}`);
  }
  return (await res.json()) as T;
}

export const api = {
  config: () => getJson<ConfigResponse>("/config"),
  // Live from the settlement log, by the console's one function (worker/index.ts); not a static file.
  payments: () => getJson<PaymentsReport>("/payments"),
  prints: () => getJson<PrintRow[]>("/prints"),
  // Not /prints/<id> — the static build writes the prints *list* at exactly that path
  // (build-static-api.ts), and a plain static filesystem can't have a file and a directory
  // with the same name.
  print: (printId: string) =>
    getJson<PrintDetailResponse>(`/prints-detail/${encodeURIComponent(printId)}`),
  models: () => getJson<ModelsResponse>("/models"),
  activity: () => getJson<ActivityResponse>("/activity"),
  quotedVsPaid: () => getJson<QuotedVsPaidResponse>("/quoted-vs-paid"),
  health: () => getJson<HealthResponse>("/health"),
};
