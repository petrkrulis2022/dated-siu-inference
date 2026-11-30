import type { Print, RunRecord } from "@touchstone/sdk";
import { D, median, type DecimalValue } from "../decimal.js";
import { callCostOf, computeClassCost, measuredCallPricing } from "./class-cost.js";
import type { ClassWeights, TaskClass } from "./basket-cost.js";
import type { PrintInput } from "./index.js";

/**
 * The class-cost file: what each constituent's correct answers cost, per task class, on one print's own executed runs.
 *
 * Written next to the print's run records as data/runs/<print_id>/class-costs.json, like spend-by-provider.json and price-check.json: derived
 * from the same records and the same pricing the print used (measuredCallPricing, computeClassCost, callCostOf), never part of the signed
 * print, and it changes no published value or methodology. The print publishes only each model's whole-basket cost; this file keeps the three
 * class costs the basket cost is the weighted sum of, and adds what a buyer choosing a model for one kind of task needs beside them: how many
 * instances passed, what was spent including the failures, and how long a call took.
 *
 * Every money figure is a decimal string at full working precision (decimal.ts: 40 significant digits), unrounded: rounding happens where a
 * figure is shown, never here (invariant 4). Rows are kept for every constituent the print lists, including those it excluded or carried
 * forward, with the print's own status and reason, so a missing model is visible rather than silently dropped.
 */

export const CLASS_COSTS_FILE = "class-costs.json";
export const CLASS_COSTS_FILE_VERSION = 1;

/** Plain names for the basket's three task classes (packages/basket: T1 extraction to a JSON schema, T2 lookup in a long document, T3 writing a
 * function that passes test cases). */
export const TASK_CLASS_NAMES: Record<TaskClass, string> = {
  T1: "structured extraction",
  T2: "long-context lookup",
  T3: "code",
};

const TASK_CLASSES: TaskClass[] = ["T1", "T2", "T3"];

export interface ClassCostsEntry {
  /** Distinct task instances run for this class. */
  instances: number;
  /** Instances that passed the class's quality gate, on any attempt. */
  passing_instances: number;
  /** Calls made, every attempt of every instance. */
  attempts: number;
  /** The print's own class cost: for each passing instance, every attempt up to and including the first pass, averaged over passing instances.
   * Absent when no instance passed. */
  class_cost_usd?: string;
  /** Why the class cost is absent (computeClassCost's own reason). */
  undefined_reason?: string;
  /** Everything spent on this class: every attempt of every instance, passing or not. */
  spend_usd: string;
  /** spend_usd divided by passing_instances: what one correct answer cost, failures included. Absent when no instance passed. */
  all_in_cost_per_pass_usd?: string;
  /** Median of every call's latency_ms. Absent when there were no calls. */
  median_latency_ms?: string;
}

export interface ClassCostsModel {
  model_id: string;
  /** The model family the print weighted this entry under (hosts of the same open weights share one), when the print weighted by family. */
  family?: string;
  /** This constituent's row in the published print. */
  print: {
    status: "measured" | "carried-forward" | "excluded" | "not-in-print";
    cost_usd?: string;
    carried_forward_from?: string;
    excluded_reason?: string;
  };
  classes: Record<TaskClass, ClassCostsEntry>;
}

export interface ClassCostsFile {
  version: typeof CLASS_COSTS_FILE_VERSION;
  print_id: string;
  date: string;
  /** keccak-256 of the print's signed body (printBodyHashHex): the hash anchored on chain. */
  print_body_hash: string;
  methodology_revision?: string;
  price_snapshot_ref: string;
  class_weights: ClassWeights;
  task_classes: Record<TaskClass, string>;
  notes: string[];
  models: ClassCostsModel[];
}

const NOTES = [
  "Derived from this print's own executed runs and priced exactly as the print priced them. Not part of the signed print; changes no published value.",
  "class_cost_usd is the print's class cost (attempts to first pass, averaged over passing instances); the print's basket cost is the class_weights-weighted sum of the three.",
  "all_in_cost_per_pass_usd divides everything spent on the class, failed instances included, by the number of passing instances.",
  "Money figures are unrounded decimal strings in USD. Results are on Touchstone's generated benchmark tasks of each class, not on any caller's own task.",
];

function entryFor(
  records: RunRecord[],
  pricing: ReturnType<typeof measuredCallPricing>,
): ClassCostsEntry {
  const classCost = computeClassCost(records, pricing);
  const spend = records.reduce((total, r) => total.plus(callCostOf(r, pricing)), new D(0));
  const latencies = records.map((r) => new D(r.latency_ms));
  return {
    instances: classCost.totalInstances,
    passing_instances: classCost.passingInstances,
    attempts: records.length,
    ...(classCost.cost !== undefined ? { class_cost_usd: classCost.cost.toString() } : {}),
    ...(classCost.undefinedReason !== undefined
      ? { undefined_reason: classCost.undefinedReason }
      : {}),
    spend_usd: spend.toString(),
    ...(classCost.passingInstances > 0
      ? { all_in_cost_per_pass_usd: spend.dividedBy(classCost.passingInstances).toString() }
      : {}),
    ...(latencies.length > 0 ? { median_latency_ms: median(latencies).toString() } : {}),
  };
}

function printStatusOf(row: Print["basket_costs"][number] | undefined): ClassCostsModel["print"] {
  if (row === undefined) return { status: "not-in-print" };
  if (row.cost_usd === undefined)
    return {
      status: "excluded",
      ...(row.excluded_reason !== undefined ? { excluded_reason: row.excluded_reason } : {}),
    };
  if (row.carried_forward_from !== undefined)
    return {
      status: "carried-forward",
      cost_usd: row.cost_usd,
      carried_forward_from: row.carried_forward_from,
    };
  return { status: "measured", cost_usd: row.cost_usd };
}

/**
 * The class-cost file for one published print, from the input the print was computed from (the same models, records and pricing flags).
 * `printBodyHash` is printBodyHashHex of the published print; it is passed in rather than computed here so this stays free of the signing code.
 */
export function computeClassCostsFile(
  input: Pick<
    PrintInput,
    | "classWeights"
    | "models"
    | "billedCostWhereReported"
    | "cachedTokensCountedOnce"
    | "weightByModelFamily"
  >,
  print: Pick<
    Print,
    "print_id" | "date" | "basket_costs" | "methodology_revision" | "price_snapshot_ref"
  >,
  printBodyHash: string,
): ClassCostsFile {
  const billed = input.billedCostWhereReported === true;
  const cachedOnce = input.cachedTokensCountedOnce === true;
  const printRows = new Map(print.basket_costs.map((row) => [row.model_id, row]));
  const inputById = new Map(input.models.map((m) => [m.model_id, m]));
  // The print's own order first, then any priced model the print does not list (not expected; kept rather than dropped).
  const ids = [
    ...print.basket_costs.map((row) => row.model_id),
    ...input.models.map((m) => m.model_id).filter((id) => !printRows.has(id)),
  ];

  const models: ClassCostsModel[] = ids.map((modelId) => {
    const model = inputById.get(modelId);
    const classes = {} as Record<TaskClass, ClassCostsEntry>;
    for (const cls of TASK_CLASSES) {
      classes[cls] = model
        ? entryFor(
            model.records.filter((r) => r.task_class === cls),
            measuredCallPricing(model, billed, cachedOnce),
          )
        : {
            instances: 0,
            passing_instances: 0,
            attempts: 0,
            undefined_reason: "no priced input for this model",
            spend_usd: "0",
          };
    }
    return {
      model_id: modelId,
      ...(input.weightByModelFamily && model?.family !== undefined ? { family: model.family } : {}),
      print: printStatusOf(printRows.get(modelId)),
      classes,
    };
  });

  return {
    version: CLASS_COSTS_FILE_VERSION,
    print_id: print.print_id,
    date: print.date,
    print_body_hash: printBodyHash,
    ...(print.methodology_revision !== undefined
      ? { methodology_revision: print.methodology_revision }
      : {}),
    price_snapshot_ref: print.price_snapshot_ref,
    class_weights: input.classWeights,
    task_classes: TASK_CLASS_NAMES,
    notes: NOTES,
    models,
  };
}

/**
 * Checks a class-cost file against the print it was derived from: every constituent the print measured today must have three class costs whose
 * class_weights-weighted sum, rounded half-up to the print's own basket_cost_dp, is exactly the print's published basket cost. Returns one line
 * per disagreement; empty means the file reproduces the print. Carried-forward and excluded rows are not checked: the print did not measure them
 * today.
 */
export function classCostsDisagreements(file: ClassCostsFile, basketCostDp: number): string[] {
  const problems: string[] = [];
  for (const model of file.models) {
    if (model.print.status !== "measured") continue;
    const implied = basketCostFromClassCosts(file, model);
    if (implied === undefined) {
      problems.push(`${model.model_id}: the print measured it, but a class cost is missing`);
      continue;
    }
    const rounded = implied.toFixed(basketCostDp, D.ROUND_HALF_UP);
    if (rounded !== model.print.cost_usd)
      problems.push(
        `${model.model_id}: class costs give ${rounded}, the print published ${model.print.cost_usd}`,
      );
  }
  return problems;
}

/** The basket cost a class-cost file implies for one model: Σ class_weights × class_cost_usd, or undefined when any class cost is absent. Used
 * to check the file against its print (the print rounds the result to its basket_cost_dp). */
export function basketCostFromClassCosts(
  file: Pick<ClassCostsFile, "class_weights">,
  model: ClassCostsModel,
): DecimalValue | undefined {
  let total = new D(0);
  for (const cls of TASK_CLASSES) {
    const cost = model.classes[cls].class_cost_usd;
    if (cost === undefined) return undefined;
    total = total.plus(new D(file.class_weights[cls]).times(cost));
  }
  return total;
}
