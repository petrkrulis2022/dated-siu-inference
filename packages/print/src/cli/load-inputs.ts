import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { runRecordUsageConvention, type ModelRegistryEntry, type PriceSnapshot, type Print, type RunManifest, type RunRecord } from "@touchstone/sdk";
import { CARRY_FORWARD_CAP_DAYS, type CarryForwardDay, type ModelInput } from "../compute/index.js";
import { billingFromRaw } from "@touchstone/harness";

/** pnpm always runs package scripts with cwd = the package directory. */
export function repoRoot(): string {
  return resolve(process.cwd(), "../..");
}

export function registryDir(): string {
  return resolve(repoRoot(), "data/registry");
}

export function runsDirFor(printId: string): string {
  return resolve(repoRoot(), "data/runs", printId);
}

/**
 * Every file that lives in a run directory (`data/runs/<print_id>/`) alongside the real run
 * records, and is never itself one — the same purpose `publication.ts`'s own `NON_PRINT_FILES`
 * serves for `data/prints/`. Both `loadRunRecords` below and `verify-support.ts`'s own on-disk
 * discrepancy scan must agree on this set, or a legitimate sibling artifact reads as an
 * undeclared run record in one of the two and not the other — found live, 2026-09-28, the first
 * carry-forward print: `spend-by-provider.json` (written by `publish-unattended.ts`, sibling to
 * the manifest, never part of it) was added here without being added there, so `verify` failed
 * every single scheduled print run from that day on, reporting a real-looking discrepancy that
 * was actually just this file. `.raw.json` files are excluded by a suffix check instead (there
 * being no fixed number of them), not by this set.
 */
export const NON_RUN_RECORD_FILES = new Set(["index.json", "reconciliation.json", "spend-by-provider.json", "price-check.json", "class-costs.json"]);

/**
 * rules-2026-11-20: every record carries the service tier and billed cost its response reported. A record written before those fields existed
 * (before 2026-11-21) gets them from its own stored raw response, read with the same function the harness uses (billingFromRaw), so a correction
 * or a verification of a print under that rule prices historical calls exactly as a new run would. A record that already carries the tier is left
 * as it is. A missing raw response fails loudly: the response is the source of the price.
 */
export async function attachResponseBilling(records: RunRecord[], runsDir: string): Promise<RunRecord[]> {
  return Promise.all(
    records.map(async (record) => {
      if (record.service_tier !== undefined) return record;
      const path = join(runsDir, record.raw_response_ref);
      const raw: unknown = JSON.parse(
        await readFile(path, "utf-8").catch(() => {
          throw new Error(`Run record ${record.run_id} points to a raw response that is not there: ${path}.`);
        }),
      );
      return { ...record, ...billingFromRaw(raw) };
    }),
  );
}

export function printsDir(): string {
  return resolve(repoRoot(), "data/prints");
}

export function reconciliationsDir(): string {
  return resolve(repoRoot(), "data/reconciliations");
}

/** Deliberately its own top-level directory, sibling to data/prints/ — not a file inside
 * data/prints/ itself, which every consumer that globs that directory (site/src/data.ts,
 * loadCarryForwardHistory below, cli/verify-all.ts's own print listing) expects to contain only
 * real, schema-valid Print objects. Found live, 2026-09-26: a first attempt put this file inside
 * data/prints/ and broke the site's own build (loadAllPrints tried to sort it as a print, crashed
 * on its missing `date` field) — moving it here means no consumer's own exclusion list ever
 * needs to know this file exists. */
export function verifyDataDir(): string {
  return resolve(repoRoot(), "data/verify");
}

export async function loadRegistry(): Promise<ModelRegistryEntry[]> {
  return JSON.parse(await readFile(join(registryDir(), "models.json"), "utf-8"));
}

/** Loads a snapshot by its exact filename, so a print pins the snapshot it actually used. */
export async function loadPriceSnapshot(fileName: string): Promise<PriceSnapshot> {
  return JSON.parse(await readFile(join(registryDir(), fileName), "utf-8"));
}

export async function latestPriceSnapshotFile(
  source: "openrouter" | "litellm" | "merged" = "merged",
): Promise<string> {
  const files = (await readdir(registryDir()))
    .filter((f) => f.startsWith(`price-snapshot-${source}-`) && f.endsWith(".json"))
    .sort();
  const latest = files.at(-1);
  if (!latest) {
    throw new Error(
      `No ${source} price snapshot in ${registryDir()}. Run "pnpm --filter @touchstone/prices run fetch:prices" first.`,
    );
  }
  return latest;
}

/**
 * Scans the directory for candidate run records. The one legitimate use of this: gathering
 * inputs for a print that doesn't exist yet (cli/publish.ts, cli/publish-unattended.ts), before
 * there's a manifest to declare what belongs to it. Every post-publish reader (verify, the MCP
 * server's data sources) must use loadDeclaredRunRecords below instead — see its own doc comment
 * for why a directory listing is not a safe stand-in for the declared list.
 */
export async function loadRunRecords(printId: string): Promise<RunRecord[]> {
  const dir = runsDirFor(printId);
  const files = (
    await readdir(dir).catch(() => {
      throw new Error(`No run records directory at ${dir}.`);
    })
  ).filter((f) => f.endsWith(".json") && !f.endsWith(".raw.json") && !NON_RUN_RECORD_FILES.has(f));

  return Promise.all(
    files.map(async (f) => JSON.parse(await readFile(join(dir, f), "utf-8")) as RunRecord),
  );
}

export async function loadRunManifest(printId: string): Promise<RunManifest> {
  const dir = runsDirFor(printId);
  const path = join(dir, "index.json");
  return JSON.parse(
    await readFile(path, "utf-8").catch(() => {
      throw new Error(
        `No run manifest at ${path}. Every print published after the manifest system shipped ` +
          `has one; older prints need backfill-run-manifest run once — see cli/backfill-run-manifest.ts.`,
      );
    }),
  ) as RunManifest;
}

/**
 * Loads run records by the print's own declared manifest (data/runs/<print_id>/index.json), not
 * by listing the directory — see writeRunManifest's doc comment (publication.ts) for why a
 * directory listing is not a safe stand-in: a same-print_id retry writes into the same
 * directory as an earlier failed attempt's leftovers, and only the manifest states which files
 * actually went into the print. A declared file that's missing on disk is a real integrity
 * problem and throws, rather than silently treating the record as absent.
 */
export async function loadDeclaredRunRecords(printId: string): Promise<RunRecord[]> {
  const dir = runsDirFor(printId);
  const manifest = await loadRunManifest(printId);
  return Promise.all(
    manifest.run_records.map(async (f) => {
      const path = join(dir, f);
      const text = await readFile(path, "utf-8").catch(() => {
        throw new Error(`Manifest for ${printId} declares "${f}", but ${path} does not exist.`);
      });
      return JSON.parse(text) as RunRecord;
    }),
  );
}

export async function loadPrint(path: string): Promise<Print> {
  return JSON.parse(await readFile(path, "utf-8")) as Print;
}

/**
 * Loads the last CARRY_FORWARD_CAP_DAYS calendar days of prior real, measured run records before
 * `beforeDate`, for computeIndex's own carry-forward step (see compute/index.ts's
 * CarryForwardDay/findCarryForward). Carries the MEASURED USAGE forward, not an already-computed
 * cost (decided live, 2026-09-27) — computeIndex reprices it at today's price snapshot, so a
 * provider's price change during an outage still shows up in the imputed row.
 *
 * Only a model that genuinely qualified on that prior day — a real `cost_usd`, per that day's own
 * published print — ever becomes a carry-forward source, and only from its own real run records
 * (loadDeclaredRunRecords, the same declared-manifest source every other reader uses, never a
 * bare directory listing). A model that was ITSELF carried-forward that day
 * (`carried_forward_from` set on its own row) is excluded from becoming a source in turn — imputed
 * usage staying within the 3-day cap of the day it was genuinely measured, not compounding past it
 * by imputing from an already-imputed day.
 *
 * Scoped to the blended print series only (filenames matching exactly "YYYY-MM-DD.json", never
 * the "-frontier"/"-commodity" tier suffixes, "index.json", or "latest.json") — the tier series
 * don't yet have carry-forward; see docs/methodology.md's Aggregation section for why that's a
 * disclosed scope decision, not an oversight. computeIndex enforces the real 3-day cap itself by
 * calendar-day arithmetic against `beforeDate`, so this deliberately casts a slightly wider net
 * (a few extra candidate days) rather than trying to duplicate that arithmetic here — harmless,
 * since anything outside the real window is simply never reached.
 */
export async function loadCarryForwardHistory(
  dir: string,
  beforeDate: string,
): Promise<CarryForwardDay[]> {
  const files = (await readdir(dir).catch(() => [] as string[])).filter((f) =>
    /^\d{4}-\d{2}-\d{2}\.json$/.test(f),
  );
  const candidateDates = files
    .map((f) => f.slice(0, "YYYY-MM-DD".length))
    .filter((date) => date < beforeDate)
    .sort()
    .reverse()
    .slice(0, CARRY_FORWARD_CAP_DAYS + 2); // a little slack; computeIndex enforces the real cap

  const days: CarryForwardDay[] = [];
  for (const date of candidateDates) {
    const print = await loadPrint(join(dir, `${date}.json`));
    const genuinelyMeasuredIds = new Set(
      print.basket_costs
        .filter((row) => row.cost_usd !== undefined && row.carried_forward_from === undefined)
        .map((row) => row.model_id),
    );
    if (genuinelyMeasuredIds.size === 0) continue;

    const allRecords = await loadDeclaredRunRecords(date).catch(() => [] as RunRecord[]);
    const recordsByModel = new Map<string, RunRecord[]>();
    for (const record of allRecords) {
      if (!genuinelyMeasuredIds.has(record.model_id)) continue;
      const list = recordsByModel.get(record.model_id) ?? [];
      list.push(record);
      recordsByModel.set(record.model_id, list);
    }
    days.push({ date, records: recordsByModel });
  }
  return days;
}

/**
 * Joins run records to their registry entry and the price snapshot's price for that model.
 * A model with runs but no price in the snapshot is reported rather than silently priced at
 * zero — a missing price must never look like free inference.
 *
 * Every registered model is included in the returned `models` array, even one with zero run
 * records — this used to `continue` past those, which meant `computeIndex` never saw them at
 * all and they simply never appeared in a print's `basket_costs`/`exchange_rate_table`, not even
 * as a gap row. That silently violated methodology.md §5's own stated invariant ("a model with
 * any undefined class is excluded from that print's headline reference set, appearing in the
 * exchange-rate table with an explicit excluded_reason rather than a silent gap") for exactly the
 * failure mode most likely to produce zero run records in the first place: a total provider-side
 * outage (an expired key, a billing failure, an API change) rather than a model that ran and
 * failed its quality gate. Confirmed live on the 2026-09-08 print: both Anthropic constituents
 * hit a billing failure on every attempt, produced no run records, and vanished from the print
 * with no disclosure — a 33% Dated SIU drop that read as a market move. `computeClassCost`
 * already has a distinct reason for this case ("no run records for this class", as opposed to
 * "all N instance(s) failed the quality gate") — passing `records: []` through here for a
 * zero-record model is all that's needed for that already-correct downstream logic to run.
 */
export function buildModelInputs(
  registry: ModelRegistryEntry[],
  snapshot: PriceSnapshot,
  records: RunRecord[],
): { models: ModelInput[]; unpriced: string[] } {
  const priceByModelId = new Map([...snapshot.entries].map((e) => [e.model_id, e]));
  const recordsByModelId = new Map<string, RunRecord[]>();
  for (const record of records) {
    const list = recordsByModelId.get(record.model_id) ?? [];
    list.push(record);
    recordsByModelId.set(record.model_id, list);
  }

  const models: ModelInput[] = [];
  const unpriced: string[] = [];

  for (const entry of registry) {
    const modelRecords = recordsByModelId.get(entry.id) ?? [];
    const price = priceByModelId.get(entry.id);
    if (!price) {
      unpriced.push(entry.id);
      continue;
    }
    models.push({
      model_id: entry.id,
      // Same model_string = the same open weights on different hosts = one model family
      // (docs/methodology.md, host weighting); read only under rules-2026-11-18 and later.
      family: entry.model_string,
      // rules-2026-11-21: whether this provider's usage.input already includes its cached tokens; read only under that revision and later.
      cachedInsideInput: runRecordUsageConvention(entry.provider).cachedInsideInput,
      reasoningInsideOutput: runRecordUsageConvention(entry.provider).reasoningInsideOutput,
      price: {
        price_in_usd_per_1m: price.price_in_usd_per_1m,
        price_out_usd_per_1m: price.price_out_usd_per_1m,
        // Found live 2026-09-25, while tracing why an OpenRouter-sourced cached rate never
        // reached a real print: this field was never copied through here at all, for any source
        // — the cached-input pricing fix (29d4be2, 2026-09-13) added it to the schema, the cost
        // formula, and litellm.ts's snapshot sourcing, but never to the one place that actually
        // hands a price to computeClassCost/computeCostOfProduction. Every model with a real,
        // published cached rate (not only the OpenRouter-routed ones this session was checking)
        // has been priced at zero on cached_input in every real print since, contradicting
        // docs/methodology.md's own "priced where a published cached rate exists" claim.
        ...(price.price_cached_in_usd_per_1m != null
          ? { price_cached_in_usd_per_1m: price.price_cached_in_usd_per_1m }
          : {}),
      },
      // rules-2026-11-20: the list price of each other tier under the pinned endpoint, so a call is list-priced at the tier its response
      // reports. Absent for a snapshot written before tiers were recorded.
      ...(price.tiers !== undefined && price.tiers.length > 0
        ? {
            tierPrices: Object.fromEntries(
              price.tiers.map((t) => [
                t.service_tier,
                {
                  price_in_usd_per_1m: t.price_in_usd_per_1m,
                  price_out_usd_per_1m: t.price_out_usd_per_1m,
                  ...(t.price_cached_in_usd_per_1m != null ? { price_cached_in_usd_per_1m: t.price_cached_in_usd_per_1m } : {}),
                },
              ]),
            ),
          }
        : {}),
      records: modelRecords,
    });
  }

  return { models, unpriced };
}
