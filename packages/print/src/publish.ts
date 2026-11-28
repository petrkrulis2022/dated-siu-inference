import { validateRunRecord, validatePrint, type Print } from "@touchstone/sdk";
import { computePrint, computeCostOfProduction, familyMapOf, type PrintInput } from "./compute/index.js";
import { signPrintBody } from "./sign/sign.js";
import { printBodyHashHex } from "./sign/canonicalise.js";
import {
  writePrint,
  writePrintsIndex,
  writeRunManifest,
  type WritePrintResult,
} from "./publication.js";
import {
  StubAttestationClient,
  type AnchorResult,
  type AttestationClient,
  anchorBestEffort,
  type AdditionalAnchor,
  type SecondaryAttestation,
} from "./anchor/attestation.js";

export interface InvalidRecordReport {
  model_id: string;
  run_id: string;
  errors: string[];
}

/**
 * The floor below which a print refuses to publish at all — methodology.md's registry
 * inclusion policy. Below this, a single constituent moves the print more than the market
 * does, which is a materially different (and materially thinner) reference set than the one
 * the registry is meant to represent, not just a worse measurement of the same thing. Found
 * live: a run against a congested/unfunded provider key qualified only 2 of 6 registered
 * models and still published — this constant exists so that can't happen silently again.
 *
 * Since the carry-forward fix (2026-09-27): counts only models genuinely measured today, never
 * a carried-forward (imputed) row. Carry-forward exists to smooth a single-constituent gap into
 * the blend, not to relax how much of the market must actually be observed before a print
 * publishes at all — a multi-provider outage papered over by imputation across most of a tier
 * would be exactly the "thinner, misrepresented reference set" this gate exists to refuse.
 */
export const MINIMUM_QUALIFYING_MODELS = 4;

/**
 * Thrown instead of a bare Error so a caller (cli/publish-unattended.ts, on a failed attempt)
 * can report the qualifying-set shortfall as structured data — qualifying/registered counts and
 * the real spend already incurred — rather than parsing it back out of the message string. The
 * message itself is unchanged, so existing callers matching on text (the workflow's own
 * grep "^Error:") keep working.
 */
export class QualifyingSetError extends Error {
  constructor(
    public readonly qualifying: number,
    public readonly registered: number,
    public readonly costUsd: string,
  ) {
    super(
      `Refusing to publish: only ${qualifying} of ${registered} registered models qualified ` +
        `(minimum ${MINIMUM_QUALIFYING_MODELS}) — this reference set is too thin to constitute a ` +
        `print, not merely a worse measurement of the usual one. See methodology.md's registry ` +
        `inclusion policy.`,
    );
    this.name = "QualifyingSetError";
  }
}

/**
 * Found live, 2026-09-08: seven of nine registered models qualified — comfortably above
 * MINIMUM_QUALIFYING_MODELS overall — but both lost constituents were the entire frontier tier's
 * priciest members, and Frontier SIU's own standalone gate correctly declined to publish that
 * day (3 of 5 qualifying, below its own minimum) while the blend published anyway, on the exact
 * same underlying tier collapse. A blend that has lost an entire tier is not a thinner
 * measurement of the same market, it is a measurement of a different one — the ~33% Dated SIU
 * drop that incident produced read as a market move, when it was two constituents vanishing to a
 * provider outage. Declining to publish is the honest failure; that misleading drop is the
 * alternative. See docs/methodology.md's Index governance for the full incident record.
 */
export class TierCollapseError extends Error {
  constructor(
    public readonly tier: "frontier" | "commodity",
    public readonly qualifying: number,
    public readonly registered: number,
  ) {
    super(
      `Refusing to publish: only ${qualifying} of ${registered} ${tier}-tier models qualified ` +
        `(minimum ${MINIMUM_QUALIFYING_MODELS}) — the overall qualifying count is high enough, but ` +
        `a blend that has lost an entire tier is a measurement of a different market, not a ` +
        `thinner measurement of the same one. See methodology.md's registry inclusion policy.`,
    );
    this.name = "TierCollapseError";
  }
}

export interface PriorAttempt {
  attempted_at: string;
  reason: string;
  qualifying_models: number;
  registered_models: number;
  cost_usd: string;
}

export interface ConstituentChange {
  model_id: string;
  change: "admitted" | "removed";
}

/**
 * Diffs the registry's current model ids against the immediately preceding print's own
 * `basket_costs` model ids — every registered model as of that print, qualifying or not, so a
 * model merely excluded from one print's reference set (a bad day, still in the registry) is
 * never confused with an actual registry removal. Returns [] when there's no previous print
 * (the very first one) or nothing changed — never fabricates a change that didn't happen.
 *
 * Deliberately a pure function over already-loaded data, not something publishPrint reaches
 * out and loads itself — the CLI already loads both the registry and the previous print for
 * other reasons, and passing them in keeps this testable without a filesystem.
 */
export function computeConstituentChanges(
  registryModelIds: string[],
  previousPrint: Pick<Print, "basket_costs"> | undefined,
): ConstituentChange[] {
  if (!previousPrint) return [];
  const previousIds = new Set(previousPrint.basket_costs.map((bc) => bc.model_id));
  const currentIds = new Set(registryModelIds);

  const admitted = registryModelIds
    .filter((id) => !previousIds.has(id))
    .map((model_id): ConstituentChange => ({ model_id, change: "admitted" }));
  const removed = [...previousIds]
    .filter((id) => !currentIds.has(id))
    .map((model_id): ConstituentChange => ({ model_id, change: "removed" }));

  return [...admitted, ...removed];
}

/**
 * Same diff as computeConstituentChanges, scoped to one tier series (design-doc §4a). The
 * registry doesn't carry per-print tier history, so this recovers which of the previous print's
 * basket_costs belonged to this tier by cross-referencing the CURRENT registry's open_weights —
 * a fair approximation since open_weights is fixed at admission (registry inclusion policy
 * criterion 4) and doesn't change over a model's life in the registry.
 *
 * `previousPrint` is always the previous Dated SIU print — published daily, covering the full
 * registry across both tiers — never a per-series previous print. This is deliberate, not a
 * shortcut: it means a tier series' very first print correctly discloses only its genuinely new
 * admissions (the models that triggered that day's registry change), not its entire founding
 * membership as if every constituent had just been admitted; and a model admitted or removed in
 * the other tier never leaks into this tier's diff as a false entry, since the previous print's
 * basket_costs is filtered down to this tier before diffing, not compared wholesale.
 *
 * Known limitation, disclosed rather than silently wrong: a model removed from the registry
 * entirely can no longer be looked up in the current registry, so it cannot be attributed to
 * either tier here and is omitted from every tier-scoped diff — it still appears correctly in
 * Dated SIU's own (registry-wide, not tier-scoped) constituent_changes.
 */
export function computeConstituentChangesForSeries(
  currentTierModelIds: string[],
  previousPrint: Pick<Print, "basket_costs"> | undefined,
  currentRegistryOpenWeightsById: Map<string, boolean>,
  wantOpenWeights: boolean,
): ConstituentChange[] {
  if (!previousPrint) return [];
  const previousTierIds = previousPrint.basket_costs
    .map((bc) => bc.model_id)
    .filter((id) => currentRegistryOpenWeightsById.get(id) === wantOpenWeights);
  // Print["basket_costs"] is a non-empty tuple by schema — this internal diffing object is
  // never itself serialised or schema-validated (only computeConstituentChanges reads
  // .basket_costs off it, to pull model ids back out), so the empty-array case genuinely
  // possible here (a tier with zero constituents as of the previous Dated SIU print — e.g. the
  // day before this tier's very first admission) is a real, valid input, not a schema
  // violation; the type is asserted past the tuple constraint rather than special-cased away,
  // so that case still correctly reads every current id in this tier as newly admitted instead
  // of silently reporting no change.
  return computeConstituentChanges(currentTierModelIds, {
    basket_costs: previousTierIds.map((model_id) => ({ model_id })),
  } as Pick<Print, "basket_costs">);
}

export interface PublishInput extends Omit<PrintInput, "status"> {
  privateKeyHex: string;
  attestationClient?: AttestationClient;
  /**
   * Further chains to anchor the same body hash on, after the required one has landed (Arc Testnet). Best-effort: each result, including a failure or a skip with its reason,
   * is recorded in `anchor.additional_anchors` and none of them can stop the print being published. `anchor` is outside the signed body, so this changes no hash.
   */
  secondaryAttestations?: SecondaryAttestation[];
  /** Refuse before signing or anchoring if the real spend for this print (every recorded
   * attempt across every registered model, per computeCostOfProduction) exceeds this — a
   * runaway-spend guard for unattended runs. Omit for manual publishing, where a human
   * already sees the cost before choosing to run at all. */
  spendCeilingUsd?: string;
  /** When supplied, writes data/runs/<print_id>/index.json — see publication.ts's
   * writeRunManifest. Optional so synthetic-fixture unit tests (no real runs/ directory on
   * disk) don't need one; both real CLI entry points (cli/publish.ts,
   * cli/publish-unattended.ts) always pass it. */
  runsDirPath?: string;
  /** Every failed attempt for this print_id before this one — the automated same-day retry's
   * disclosure (docs/methodology.md's Index governance, retry policy). Known before signing
   * (unlike superseded_by/anchor), so it's part of the signed body — see print.schema.json. */
  priorAttempts?: PriorAttempt[];
  /** Registry membership changes taking effect as of this print — see
   * computeConstituentChanges. Known before signing, so part of the signed body like
   * priorAttempts, not added after the fact like superseded_by/anchor. */
  constituentChanges?: ConstituentChange[];
  /** Which tier grade this print is — design-doc §4a's "grades, not refineries" segmentation.
   * Absent means the blended Dated SIU itself. Known before signing (decided before
   * computation starts, unlike superseded_by/anchor), so part of the signed body — see
   * print.schema.json. */
  series?: "frontier" | "commodity";
  /** Every registry model's own tier, keyed by model id — used only when `series` is absent
   * (the blend), to additionally require each tier to independently clear
   * MINIMUM_QUALIFYING_MODELS, not just the overall count (see TierCollapseError). Omit for a
   * standalone tier print (already single-tier by construction — this would be redundant with
   * its own overall check) or a synthetic-fixture unit test that doesn't care about tiers. Real
   * CLI callers always pass it, built from the same registry they already load. */
  openWeightsById?: Map<string, boolean>;
  /** Present on a correction (publish-correction.ts): the print this numbered revision corrects and why. Known before signing, so part of the
   * signed body; the original gains superseded_by, outside its own signed body. */
  supersedes?: NonNullable<Print["supersedes"]>;
}

export interface PublishResult {
  print: Print;
  write: WritePrintResult;
  indexPath: string;
  anchor: AnchorResult;
}

/**
 * Every run record across every model, schema-validated. build1-spec.md §9 (P9): "must refuse
 * to publish if any run record fails schema validation." This is deliberately a separate,
 * explicit gate — computeClassCost's arithmetic would happily read a malformed record's
 * present fields and produce a wrong number silently, rather than an error. Schema validation
 * here catches what arithmetic alone would not.
 */
export function findInvalidRecords(input: Pick<PrintInput, "models">): InvalidRecordReport[] {
  const invalid: InvalidRecordReport[] = [];
  for (const model of input.models) {
    for (const record of model.records) {
      const result = validateRunRecord(record);
      if (!result.valid) {
        invalid.push({ model_id: model.model_id, run_id: record.run_id, errors: result.errors });
      }
    }
  }
  return invalid;
}

/**
 * The publication pipeline from computed run records through to a signed, anchored, written
 * print — build1-spec.md §7.
 *
 * Deliberately does NOT run the harness or ask for confirmation: those are money-spending and
 * interactive concerns that belong in the CLI layer, not in a function unit tests call
 * directly with synthetic data.
 *
 * Always publishes `status: "provisional"` — only reconciliation (a separate step, comparing
 * summed run costs against a real invoice) can promote a print to final. Nothing in this
 * function is capable of marking one final itself.
 */
export async function publishPrint(printsDir: string, input: PublishInput): Promise<PublishResult> {
  const invalid = findInvalidRecords(input);
  if (invalid.length > 0) {
    const detail = invalid
      .map((r) => `${r.model_id}/${r.run_id}: ${r.errors.join("; ")}`)
      .join("\n  ");
    throw new Error(
      `Refusing to publish: ${invalid.length} run record(s) failed schema validation:\n  ${detail}`,
    );
  }

  const { body } = computePrint({ ...input, status: "provisional" });

  // Refuse before signing or anchoring — a print below the floor should never spend anchor gas
  // or produce a signed artifact in the first place, not just fail some later review.
  //
  // Genuinely measured today, excluding carried-forward (imputed) rows — decided live,
  // 2026-09-27: an imputed constituent still contributes to the actual blend (it's a real,
  // repriced measurement from a recent day, just not today's), but must never count toward
  // "enough of the market was actually measured today" — otherwise a multi-provider outage
  // could publish a print that's mostly imputed data and still clear the gate. The gate is
  // about how much of TODAY's market was actually observed; carry-forward smooths the blend,
  // it doesn't relax what counts as having observed it.
  const qualifyingIds = [...body.basket_costs]
    .filter((m) => m.cost_usd !== undefined && m.carried_forward_from === undefined)
    .map((m) => m.model_id);
  // rules-2026-11-18: under one weight per model family, the minimum counts model families too —
  // two hosts of the same open weights are one model's worth of the market, not two. Before that
  // revision every entry counted as its own family, exactly as before.
  const familyOf = input.weightByModelFamily ? familyMapOf(input.models) : undefined;
  const countOf = (ids: string[]) =>
    familyOf ? new Set(ids.map((id) => familyOf.get(id) ?? id)).size : ids.length;
  if (countOf(qualifyingIds) < MINIMUM_QUALIFYING_MODELS) {
    throw new QualifyingSetError(
      countOf(qualifyingIds),
      countOf(body.basket_costs.map((m) => m.model_id)),
      body.cost_of_production_usd,
    );
  }

  // The overall count above can pass while one tier has quietly collapsed underneath it — found
  // live, 2026-09-08 (TierCollapseError's own doc comment has the incident). Only meaningful for
  // the blend (a standalone tier print is already single-tier, checked by the gate above); only
  // gates a tier that has at least one registered constituent, so a registry era with no
  // frontier constituents at all (this project's own real history before 2026-08-30) is never
  // retroactively invalid — a tier that was never part of the registry isn't one the blend can
  // be said to have "lost."
  if (!input.series && input.openWeightsById) {
    for (const wantOpenWeights of [true, false] as const) {
      const tier = wantOpenWeights ? "commodity" : "frontier";
      const registeredInTier = countOf(
        [...input.openWeightsById.entries()]
          .filter(([, ow]) => ow === wantOpenWeights)
          .map(([id]) => id),
      );
      if (registeredInTier === 0) continue;
      const qualifyingInTier = countOf(
        qualifyingIds.filter((id) => input.openWeightsById!.get(id) === wantOpenWeights),
      );
      if (qualifyingInTier < MINIMUM_QUALIFYING_MODELS) {
        throw new TierCollapseError(tier, qualifyingInTier, registeredInTier);
      }
    }
  }

  // Same "refuse before signing or anchoring" shape as the qualifying-set gate above — a
  // runaway-cost print should never spend anchor gas or produce a signed artifact either.
  if (input.spendCeilingUsd !== undefined) {
    const spent = computeCostOfProduction(input.models);
    if (spent.greaterThan(input.spendCeilingUsd)) {
      throw new Error(
        `Refusing to publish: cost of production $${spent.toString()} exceeds the configured ` +
          `ceiling of $${input.spendCeilingUsd}.`,
      );
    }
  }

  const bodyWithDisclosures = {
    ...body,
    ...(input.priorAttempts && input.priorAttempts.length > 0
      ? { prior_attempts: input.priorAttempts }
      : {}),
    ...(input.constituentChanges && input.constituentChanges.length > 0
      ? { constituent_changes: input.constituentChanges }
      : {}),
    ...(input.series ? { series: input.series } : {}),
    ...(input.supersedes ? { supersedes: input.supersedes } : {}),
  };
  const signed = signPrintBody(bodyWithDisclosures, input.privateKeyHex);

  const client = input.attestationClient ?? new StubAttestationClient();
  // The date and methodology version are what a V2 chain's attestation binds besides the hash; a V1 client ignores them.
  const context = { printDate: signed.date, methodologyVersion: signed.methodology_version };
  const anchor = await client.postPrint(printBodyHashHex(signed), signed.version, context);

  // A failed anchor is not a lesser publish, it's an unverifiable one — and once written,
  // the append-only guard on writePrint makes that permanent for this print_id. A human
  // running this manually would notice `anchor.status: "failed"` and choose not to commit
  // it; automation has no such human, so this refuses outright rather than writing a print
  // that claims verifiability it doesn't have.
  if (anchor.status === "failed") {
    throw new Error(
      `Refusing to publish: anchoring failed (${anchor.notes ?? "no further detail"}). ` +
        `Nothing was signed to disk or committed.`,
    );
  }

  // The required chain has landed, so the print is publishable whatever happens next. Each further chain is tried in turn and its outcome recorded, never thrown.
  const hash = printBodyHashHex(signed);
  const additional: AdditionalAnchor[] = [];
  for (const secondary of input.secondaryAttestations ?? []) additional.push(await anchorBestEffort(secondary, hash, signed.version, context));
  const print: Print = { ...signed, anchor: additional.length > 0 ? { ...anchor, additional_anchors: additional } : anchor };

  // signPrintBody already validated `signed`; anchor is new since, so validate the final
  // object too rather than assume adding it can't have broken anything.
  const finalCheck = validatePrint(print);
  if (!finalCheck.valid) {
    throw new Error(
      `Refusing to publish: print failed schema validation after anchoring: ${finalCheck.errors.join("; ")}`,
    );
  }

  const write = await writePrint(printsDir, print);
  const indexPath = await writePrintsIndex(printsDir);

  if (input.runsDirPath !== undefined) {
    await writeRunManifest(
      input.runsDirPath,
      print,
      input.models.flatMap((m) => m.records),
    );
  }

  return { print, write, indexPath, anchor };
}
