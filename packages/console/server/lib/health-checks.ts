import type { PriceSnapshot, Print } from "@touchstone/sdk";
import type { GasBalance } from "./gas-wallets.js";

type ExchangeRateRow = Print["exchange_rate_table"][number];
type PriceEntry = PriceSnapshot["entries"][number];

export interface GateFailure {
  print_id: string;
  model_id: string;
  reason: string;
}

export interface SubsidisedEntry {
  model_id: string;
  price_in_usd_per_1m: string;
  price_out_usd_per_1m: string;
}

/** A print missing an anchor on one chain. chain "none" means the print records no anchor at all. */
export interface UnanchoredPrint {
  print_id: string;
  date: string;
  chain: string;
  chainLabel: string;
  anchorStatus: string;
}

/** One chain's anchoring record across every print that tried it. First and latest are by when the anchor was posted. */
export interface ChainAnchorSummary {
  chain: string;
  chainLabel: string;
  anchoredCount: number;
  firstAnchored: string | null;
  latestAnchored: string | null;
  missingCount: number;
}

const CHAIN_LABELS: Record<string, string> = {
  "base-sepolia": "Base Sepolia",
  "arc-testnet": "Arc Testnet",
  "base-mainnet": "Base mainnet",
  "arc-mainnet": "Arc mainnet",
  "kite-testnet": "Kite Testnet",
  "kite-mainnet": "Kite mainnet",
};

export function chainLabel(chain: string): string {
  return CHAIN_LABELS[chain] ?? chain;
}

export interface StaleProvisionalPrint {
  print_id: string;
  date: string;
  daysSincePublished: number;
}

export interface HealthReport {
  latestPrint: { print_id: string; date: string } | null;
  gateFailuresInLatestPrint: GateFailure[];
  subsidisedModels: SubsidisedEntry[];
  priceSnapshotIsStale: boolean;
  priceSnapshotTimestamp: string | null;
  unanchoredPrints: UnanchoredPrint[];
  anchorChains: ChainAnchorSummary[];
  staleProvisionalPrints: StaleProvisionalPrint[];
  reconciledPrintCount: number;
  reconciliationWindowDays: number;
  gasBalances: GasBalance[];
}

const ANCHORED_STATUSES = new Set(["anchored", "already-anchored"]);
/** No specific deadline is stated anywhere in docs/methodology.md — one full weekly cadence
 * cycle (build1-spec.md §12's stated cadence) is the natural default for "past the
 * reconciliation window"; overridable per call. */
const DEFAULT_RECONCILIATION_WINDOW_DAYS = 7;

export interface ComputeHealthInput {
  prints: Print[];
  latestPriceSnapshot: PriceSnapshot | null;
  /** Already read by the caller (./gas-wallets.ts's readGasBalances), so this stays pure. */
  gasBalances?: GasBalance[];
  /** docs/methodology.md §7: which print_ids have a signed reconciliation record — this, not
   * print.status (permanently "provisional" on every print's own signed body), is what "final"
   * means. Defaults to empty so a caller not yet passing it degrades to "everything provisional
   * past the window," the same behaviour this had before the field existed. */
  reconciledPrintIds?: Set<string>;
  now?: Date;
  reconciliationWindowDays?: number;
}

/** Pure: every input is already-loaded data, no I/O here — the route handler does the loading
 * (loadAllPrints, the gas balances, reading the latest snapshot file). */
export function computeHealthReport(input: ComputeHealthInput): HealthReport {
  const now = input.now ?? new Date();
  const windowDays = input.reconciliationWindowDays ?? DEFAULT_RECONCILIATION_WINDOW_DAYS;
  const latest = input.prints.at(-1) ?? null;

  const gateFailuresInLatestPrint: GateFailure[] = latest
    ? latest.exchange_rate_table
        .filter((row: ExchangeRateRow) => row.excluded_reason)
        .map((row: ExchangeRateRow) => ({
          print_id: latest.print_id,
          model_id: row.model_id,
          reason: row.excluded_reason!,
        }))
    : [];

  const subsidisedModels: SubsidisedEntry[] = (input.latestPriceSnapshot?.entries ?? [])
    .filter((e: PriceEntry) => e.subsidised)
    .map((e: PriceEntry) => ({
      model_id: e.model_id,
      price_in_usd_per_1m: e.price_in_usd_per_1m,
      price_out_usd_per_1m: e.price_out_usd_per_1m,
    }));

  const priceSnapshotTimestamp = input.latestPriceSnapshot?.timestamp ?? null;
  const priceSnapshotIsStale = Boolean(
    latest && priceSnapshotTimestamp && new Date(priceSnapshotTimestamp) < new Date(latest.date),
  );

  const { unanchoredPrints, anchorChains } = summariseAnchors(input.prints);

  const reconciledPrintIds = input.reconciledPrintIds ?? new Set<string>();
  const staleProvisionalPrints: StaleProvisionalPrint[] = input.prints
    .filter((p) => !reconciledPrintIds.has(p.print_id))
    .map((p) => {
      const days = Math.floor((now.getTime() - new Date(p.date).getTime()) / (1000 * 60 * 60 * 24));
      return { print_id: p.print_id, date: p.date, daysSincePublished: days };
    })
    .filter((p) => p.daysSincePublished > windowDays);

  return {
    latestPrint: latest ? { print_id: latest.print_id, date: latest.date } : null,
    gateFailuresInLatestPrint,
    subsidisedModels,
    priceSnapshotIsStale,
    priceSnapshotTimestamp,
    unanchoredPrints,
    anchorChains,
    staleProvisionalPrints,
    reconciledPrintCount: input.prints.filter((p) => reconciledPrintIds.has(p.print_id)).length,
    reconciliationWindowDays: windowDays,
    gasBalances: input.gasBalances ?? [],
  };
}

interface RecordedAnchor {
  status: string;
  postedAt?: string;
}

/** Each chain a print records: the primary anchor and every additional one. */
function anchorsOf(print: Print): Map<string, RecordedAnchor> {
  const chains = new Map<string, RecordedAnchor>();
  if (!print.anchor) return chains;
  chains.set(print.anchor.chain, { status: print.anchor.status, postedAt: print.anchor.posted_at });
  for (const extra of print.anchor.additional_anchors ?? []) {
    chains.set(extra.chain, { status: extra.status, postedAt: extra.posted_at });
  }
  return chains;
}

/**
 * Checks every chain a print is anchored on, not only the first. A recorded attempt that did not anchor
 * (failed, skipped) is always flagged. A chain absent from a print is flagged only if the print was
 * published after that chain's first anchor was posted: earlier prints were never meant to be anchored
 * there. Publication time is the print's primary anchor's posted_at, not its date, because a re-issued
 * print (a "b" print) carries an old date but is published, and anchored on the newer chains, much later.
 * A print with no anchor at all is flagged as chain "none".
 */
export function summariseAnchors(prints: readonly Print[]): {
  unanchoredPrints: UnanchoredPrint[];
  anchorChains: ChainAnchorSummary[];
} {
  const perPrint = prints.map(anchorsOf);
  const chains: string[] = [];
  const chainStart = new Map<string, string>();
  for (const anchors of perPrint) {
    for (const [chain, a] of anchors) {
      if (!chains.includes(chain)) chains.push(chain);
      if (ANCHORED_STATUSES.has(a.status) && a.postedAt) {
        const start = chainStart.get(chain);
        if (start === undefined || a.postedAt < start) chainStart.set(chain, a.postedAt);
      }
    }
  }

  const unanchoredPrints: UnanchoredPrint[] = [];
  const summaries = new Map<string, ChainAnchorSummary>(
    chains.map((chain) => [
      chain,
      { chain, chainLabel: chainLabel(chain), anchoredCount: 0, firstAnchored: null, latestAnchored: null, missingCount: 0 },
    ]),
  );

  const firstPosted = new Map<string, string>();
  const latestPosted = new Map<string, string>();
  prints.forEach((print, i) => {
    const anchors = perPrint[i]!;
    if (anchors.size === 0) {
      unanchoredPrints.push({ print_id: print.print_id, date: print.date, chain: "none", chainLabel: "No anchor at all", anchorStatus: "none" });
      return;
    }
    const publishedAt = print.anchor?.posted_at;
    for (const chain of chains) {
      const summary = summaries.get(chain)!;
      const a = anchors.get(chain);
      if (a !== undefined && ANCHORED_STATUSES.has(a.status)) {
        summary.anchoredCount += 1;
        // First and latest by when the anchor was posted (falling back to publication order).
        const posted = a.postedAt ?? "";
        const first = firstPosted.get(chain);
        if (first === undefined || posted < first) {
          firstPosted.set(chain, posted);
          summary.firstAnchored = print.print_id;
        }
        const latest = latestPosted.get(chain);
        if (latest === undefined || posted >= latest) {
          latestPosted.set(chain, posted);
          summary.latestAnchored = print.print_id;
        }
        continue;
      }
      const start = chainStart.get(chain);
      const publishedAfterStart = start !== undefined && publishedAt !== undefined && publishedAt > start;
      if (a !== undefined || publishedAfterStart) {
        summary.missingCount += 1;
        unanchoredPrints.push({
          print_id: print.print_id,
          date: print.date,
          chain,
          chainLabel: summary.chainLabel,
          anchorStatus: a?.status ?? "none",
        });
      }
    }
  });

  return { unanchoredPrints, anchorChains: [...summaries.values()] };
}
