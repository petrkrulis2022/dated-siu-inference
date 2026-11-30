import { readFile, readdir } from "node:fs/promises";
import { basename, join } from "node:path";
import type { Print, RunRecord } from "@touchstone/sdk";
import { D, NON_RUN_RECORD_FILES, roundSignificantFigures, sum } from "@touchstone/print";

const NON_PRINT_FILES = new Set(["latest.json", "index.json"]);

/**
 * `Σ weight × basket_cost`, rounded to the same 4-significant-figure rule the print pipeline
 * itself now uses (`packages/print/src/rounding.ts`'s `DEFAULT_ROUNDING`, docs/methodology.md's
 * Rounding section) — recomputed from a print's own already-published, already-signed
 * `basket_costs`/`weights` fields, not a new mechanism. Used to plot a second series-chart line
 * carrying real precision a print's own `dated_siu` field lost to a coarser historical rounding
 * rule (found live, 2026-09-25 — 23 straight days of Commodity SIU published the identical
 * "0.0014"). Undefined only if a print is missing the fields a published print always has —
 * never silently 0.
 */
export function recomputeDatedSiu(print: Pick<Print, "basket_costs" | "weights">): string | undefined {
  const costByModel = new Map(
    print.basket_costs.filter((r) => r.cost_usd !== undefined).map((r) => [r.model_id, r.cost_usd as string]),
  );
  const terms = [];
  for (const { model_id, weight } of print.weights.values) {
    const cost = costByModel.get(model_id);
    if (cost === undefined) return undefined;
    terms.push(new D(weight).times(cost));
  }
  return roundSignificantFigures(sum(terms), 4);
}

export interface PrintIndexEntry {
  print_id: string;
  date: string;
  status: "provisional" | "final";
  dated_siu: string;
  /** `recomputeDatedSiu` above, carried on the index entry so the series chart can plot it
   * alongside the canonical `dated_siu` — derived, not itself a published/signed figure. */
  recomputed_dated_siu?: string;
  superseded_by?: { print_id: string; reason: string };
  constituent_changes?: { model_id: string; change: "admitted" | "removed" }[];
  /** Absent means the blended Dated SIU itself — see print.schema.json's series field. */
  series?: "frontier" | "commodity";
  /** Carried through so a later print's page can quantify how much of its move against this one
   * is compositional (admitted/removed constituents) vs. movement among constituents present in
   * both — see print-page.ts's renderConstituentChangesNotice. Optional for the same reason every
   * other field here is: an entry built before this field existed must stay valid. */
  basket_costs?: Print["basket_costs"];
  /**
   * Whether a signed reconciliation record exists for this print — docs/methodology.md §7. This,
   * not `status` (which stays "provisional" on every print's own signed body forever, by design),
   * is what "final" actually means; computed once at build time from data/reconciliations/ via
   * @touchstone/print's loadReconciledPrintIds and carried on every index entry so renderers stop
   * reading `.status` to decide final-vs-provisional. Optional only so an entry built before this
   * field existed still type-checks; build.ts always sets it.
   */
  final?: boolean;
}

/** Every published print, oldest first. Renders directly from data/prints/ — build1-spec.md §7. */
export async function loadAllPrints(printsDir: string): Promise<Print[]> {
  const files = (await readdir(printsDir).catch(() => [] as string[])).filter(
    (f) => f.endsWith(".json") && !NON_PRINT_FILES.has(f),
  );
  const prints: Print[] = await Promise.all(
    files.map(async (f) => JSON.parse(await readFile(join(printsDir, f), "utf-8")) as Print),
  );
  prints.sort((a: Print, b: Print) => a.date.localeCompare(b.date));
  return prints;
}

/**
 * Same filtering @touchstone/print's loadRunRecords uses, but taking an explicit runs root
 * instead of deriving one from process.cwd() — that derivation assumes a caller two directory
 * levels below the repo root (true for every packages/* caller), which site/ (one level below
 * root) doesn't satisfy. Matches loadAllPrints's own explicit-directory convention.
 */
export async function loadRunRecordsFor(runsDir: string, printId: string): Promise<RunRecord[]> {
  const dir = join(runsDir, printId);
  const files = (await readdir(dir).catch(() => [] as string[])).filter(
    (f) =>
      f.endsWith(".json") &&
      !f.endsWith(".raw.json") &&
      // Shared with @touchstone/print's own loadRunRecords/verify-support.ts — a third private
      // copy of this exclusion list is exactly how this broke *again*: index.json was excluded
      // here by hand after crashing this exact renderer once already (see the git history this
      // comment used to sit in), but nothing propagated that fix when spend-by-provider.json was
      // added as a second sibling file, so this site build crashed on the first print that ever
      // actually had one (2026-09-28, the first carry-forward print) — the identical failure,
      // one file later, because there were two lists to remember instead of one to import.
      !NON_RUN_RECORD_FILES.has(f),
  );
  return Promise.all(
    files.map(async (f) => JSON.parse(await readFile(join(dir, f), "utf-8")) as RunRecord),
  );
}

/** Mirrors Print["prior_attempts"][number] (@touchstone/sdk) — the site's own Incident type
 * isn't schema-validated, so this is a hand-kept sibling, not an import; both are written by
 * the same workflow step and must stay in sync by convention. */
export interface PriorAttemptDisclosure {
  attempted_at: string;
  reason: string;
  qualifying_models: number;
  registered_models: number;
  cost_usd: string;
}

export interface Incident {
  date: string;
  run_url: string;
  reason: string;
  /** Per-model/task-class infrastructure-failure breakdown (harness's
   * formatInfraFailureSummary), when the failure was the qualifying-set gate rather than
   * something earlier in the pipeline — absent (or older incidents predating this field) means
   * either no infrastructure failures occurred, or the failure happened before the harness ran. */
  infra_failures?: string | null;
  /** Real counts/spend for this specific attempt — absent on incidents recorded before this
   * field existed, or a refusal type that doesn't compute a qualifying-set count at all. */
  qualifying_models?: number | null;
  registered_models?: number | null;
  cost_usd?: string | null;
  /** Present when this incident is itself the same-day retry and it also failed — the earlier
   * attempt's own record, chained rather than lost. Absent means this is the first attempt. */
  prior_attempts?: PriorAttemptDisclosure[] | null;
  occurred_at: string;
  /** A plain-language note the publisher added to the record afterwards, stating why the day has
   * no print. Never written by the workflow; the workflow's own fields above stay as recorded. */
  note?: string | null;
}

/**
 * A day the scheduled publish-print.yml run failed to produce a print — written by that
 * workflow itself on any abort (`.github/workflows/publish-print.yml`'s "Record a failed run"
 * step), never fabricated here. Absence from data/prints/ for a given date is not itself
 * evidence of a failure (build1-spec.md's cadence allows a late print, published "as soon as it
 * genuinely is available" — see docs/methodology.md's Index governance) — only an explicit
 * incident record is.
 */
export async function loadIncidents(incidentsDir: string): Promise<Incident[]> {
  const files = (await readdir(incidentsDir).catch(() => [] as string[])).filter((f) =>
    f.endsWith(".json"),
  );
  const incidents: Incident[] = await Promise.all(
    files.map(async (f) => JSON.parse(await readFile(join(incidentsDir, f), "utf-8")) as Incident),
  );
  incidents.sort((a, b) => a.date.localeCompare(b.date));
  return incidents;
}

/**
 * A dated notice the publisher posts on the prints pages (data/prints/notices/*.json): an error found in published prints, disclosed before its
 * correction (docs/methodology.md, Index governance, error procedure). Plain text only, escaped on render. Written by hand, never by a workflow,
 * and never edited after publication: a later development is a new notice.
 */
export interface Notice {
  /** The file name without .json, e.g. "2026-11-21-pricing-errors"; the page anchor is `notice-<id>`, which a print's correction note can name. */
  id: string;
  /** The date the notice was published (YYYY-MM-DD). */
  date: string;
  title: string;
  sections: Array<{ heading?: string; text?: string; items?: string[] }>;
}

export async function loadNotices(noticesDir: string): Promise<Notice[]> {
  const files = (await readdir(noticesDir).catch(() => [] as string[])).filter((f) => f.endsWith(".json"));
  const notices: Notice[] = await Promise.all(
    files.map(async (f) => JSON.parse(await readFile(join(noticesDir, f), "utf-8")) as Notice),
  );
  notices.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return notices;
}

export interface ChainInfo {
  attestationAddress: string;
  publisherAddress: string;
  explorerBaseUrl: string;
  /** The name a print's `anchor.chain` uses and the deployment file carries: "base-sepolia", "arc-testnet". Unset in a bare fixture, which reads as Base Sepolia. */
  slug?: string;
  /** "Base Sepolia", "Arc Testnet". */
  name?: string;
  chainId?: number;
  /**
   * Whether prints are being anchored on this chain. The contract can be deployed long before the first anchor, and a page must not imply
   * anchors that do not exist: a chain that is not live shows its contract and says no print has been anchored on it yet.
   */
  anchoringLive?: boolean;
  /** The date of the oldest print that carries an anchor on this chain: anchoring there began with it. Derived from the prints, never typed in. */
  anchoringStartedOn?: string;
  /** 1: TouchstoneAttestation, whose publisher is fixed. 2: TouchstoneAttestationV2 (Base and Arc mainnet), whose admin can replace the publisher. Unset in a bare fixture, which reads as 1. */
  contractVersion?: 1 | 2;
  /** The address that can replace the publisher of a second-contract chain. Not set for the first contract, which has none. */
  adminAddress?: string;
  /** A public JSON-RPC endpoint for the chain, from its deployment record: where a second-contract anchor is checked. */
  rpcUrl?: string;
}

interface DeploymentRecord {
  network: { name?: string; chainId?: number; explorer: string; rpcUrl?: string };
  contracts: {
    TouchstoneAttestation?: { address: string; constructorArgs: { publisher_: string } };
    TouchstoneAttestationV2?: { address: string; constructorArgs: { publisher_: string; admin_?: string } };
  };
}

/** The chain every print must be anchored on. The others are best-effort and are live only once a print carries an anchor on them (withAnchoringFromPrints). */
export const ANCHORING_LIVE: ReadonlySet<string> = new Set(["base-sepolia"]);

/**
 * The attestation contract a chain anchors on, read from the checked-in deployment record (data/deployments/*.json) rather than hand-typed. A chain's record has
 * the first contract (TouchstoneAttestation) or only the second (TouchstoneAttestationV2, on the mainnets); the first wins where both are deployed, because on
 * the test chains it is the one prints are anchored on. The first contract has no publisher-rotation path, so its constructor arg is a permanent fact; the
 * second's is only what it was deployed with, since its admin can replace the publisher.
 */
export async function loadChainInfo(deploymentFile: string): Promise<ChainInfo> {
  const record: DeploymentRecord = JSON.parse(await readFile(deploymentFile, "utf-8"));
  const slug = basename(deploymentFile, ".json");
  const first = record.contracts.TouchstoneAttestation;
  const second = record.contracts.TouchstoneAttestationV2;
  const contract = first ?? second;
  if (!contract) throw new Error(`${basename(deploymentFile)}: no attestation contract (neither TouchstoneAttestation nor TouchstoneAttestationV2) in the deployment record`);
  const adminAddress = first === undefined ? second?.constructorArgs.admin_ : undefined;
  return {
    attestationAddress: contract.address,
    publisherAddress: contract.constructorArgs.publisher_,
    explorerBaseUrl: record.network.explorer,
    contractVersion: first === undefined ? 2 : 1,
    ...(adminAddress !== undefined ? { adminAddress } : {}),
    ...(record.network.rpcUrl !== undefined ? { rpcUrl: record.network.rpcUrl } : {}),
    slug,
    ...(record.network.name !== undefined ? { name: record.network.name } : {}),
    ...(record.network.chainId !== undefined ? { chainId: record.network.chainId } : {}),
    anchoringLive: ANCHORING_LIVE.has(slug),
  };
}

/** Every chain's attestation contract, Base Sepolia first and the mainnets last: the order the page's sections follow. */
export async function loadChains(deploymentsDir: string): Promise<ChainInfo[]> {
  return Promise.all(["base-sepolia", "arc-testnet", "base-mainnet", "arc-mainnet"].map((slug) => loadChainInfo(join(deploymentsDir, `${slug}.json`))));
}

/**
 * Whether anchoring on each chain is live, and since when, read from the prints themselves: a chain other than the first is live once some print carries an anchor on it
 * that landed. Nothing is typed in, so a page can never claim anchors that do not exist, nor go on saying "not started" after they do.
 */
export function withAnchoringFromPrints(chains: ChainInfo[], prints: Pick<Print, "date" | "anchor">[]): ChainInfo[] {
  return chains.map((chain, index) => {
    if (index === 0) return chain;
    const slug = chain.slug;
    const landed = prints
      .filter((p) => p.anchor?.additional_anchors?.some((a) => a.chain === slug && (a.status === "anchored" || a.status === "already-anchored")))
      .map((p) => p.date)
      .sort();
    return landed.length === 0 ? { ...chain, anchoringLive: false } : { ...chain, anchoringLive: true, anchoringStartedOn: landed[0] };
  });
}

